#include "../compat/jsb_class_members.h"
#include "jsb_environment.h"
#if JSB_WITH_V8
#include "../impl/v8/jsb_v8_property.h"
#endif

#include "jsb_bridge_module_loader.h"
#include "jsb_godot_module_loader.h"
#include "jsb_transpiler.h"
#include "jsb_ref.h"
#include "jsb_bridge_helper.h"
#include "jsb_builtins.h"
#include "jsb_object_bindings.h"
#include "jsb_type_convert.h"
#include "jsb_class_register.h"
#include "jsb_worker.h"
#include "jsb_essentials.h"
#include "jsb_amd_module_loader.h"
#include "jsb_thread_safe_for_nodes_scope.h"
#include "jsb_react_bridge.h"
#include "jsb_engine_run_lease.h"
#include "jsb_resource_scopes.h"
#include "jsb_engine_host_operations.h"
#include "jsb_native_world.h"

#include "../internal/jsb_path_util.h"
#include "../internal/jsb_class_util.h"
#include "../internal/jsb_variant_util.h"
#include "../internal/jsb_settings.h"
#include "../jsb_project_preset.h"

#ifdef TOOLS_ENABLED
#if GODOT_4_5_OR_NEWER
#include "editor/settings/editor_settings.h"
#else
#include "editor/editor_settings.h"
#endif
#endif
#include "main/performance.h"
#include "core/io/resource_loader.h"
#include "core/os/thread_safe.h"
#include "scene/main/node.h"

//TODO remove this
#include "../weaver/jsb_script.h"
#include "modules/GodotJS/weaver/jsb_script_instance.h"
#include "modules/GodotJS/weaver/jsb_script_language.h"

#if JSB_WITH_WEB
#include "../impl/web/jsb_web_interop.h"

extern "C" int godotjs_script_diagnostics_abi()
{
    return 1;
}
#endif

#if !JSB_WITH_STATIC_BINDINGS
#include "jsb_primitive_bindings_reflect.h"
#define register_primitive_bindings(param) register_primitive_bindings_reflect(param)
#else
#include "jsb_primitive_bindings_static.h"
#define register_primitive_bindings(param) register_primitive_bindings_static(param)
#endif

namespace jsb
{
#if JSB_V8_CPPGC
    // for cppgc wrapper descriptor
    enum
    {
        kWrapperTypeIndex,
        kWrapperInstanceIndex,
        kWrapperFieldCount,
    };
    namespace { const uint16_t kWrapperID = 1; }
#endif

    struct EnvironmentStore
    {
        std::vector<std::shared_ptr<Environment>> get_list()
        {
            std::vector<std::shared_ptr<Environment>> rval;
            lock_.lock();
            for (const auto& entry : all_runtimes_)
            {
                if (auto env = entry.value.lock()) rval.push_back(std::move(env));
            }
            lock_.unlock();
            return rval;
        }

        // The pointer is only a lookup key. Never dereference an unowned runtime.
        std::shared_ptr<Environment> access(void* p_runtime)
        {
            std::shared_ptr<Environment> rval;
            lock_.lock();
            if (const auto* weak = all_runtimes_.getptr(p_runtime)) rval = weak->lock();
            lock_.unlock();
            return rval;
        }

        // Promote under the registry lock, then inspect immutable owner identity
        // after unlocking. Dropping a snapshot's last strong reference can run
        // dispose(), which removes its entry and must not reenter this lock.
        std::shared_ptr<Environment> access()
        {
            const auto environments = get_list();
            for (const auto& env : environments)
            {
                if (env->thread_id_ != Thread::UNASSIGNED_ID && env->is_caller_thread()) return env;
            }
            return {};
        }

        void add(const std::shared_ptr<Environment>& p_runtime)
        {
            lock_.lock();
            jsb_check(!all_runtimes_.has(p_runtime.get()));
            all_runtimes_.insert(p_runtime.get(), p_runtime);
            lock_.unlock();
        }

        void remove(void* p_runtime)
        {
            lock_.lock();
            // A constructed runtime need not have reached init()/publication.
            all_runtimes_.erase(p_runtime);
            lock_.unlock();
        }

        jsb_force_inline static EnvironmentStore& get_shared()
        {
            static EnvironmentStore global_store;
            return global_store;
        }

    private:
        BinaryMutex lock_;
        HashMap<void*, std::weak_ptr<Environment>> all_runtimes_;
    };

    std::vector<std::shared_ptr<Environment>> Environment::all_environments()
    {
        return EnvironmentStore::get_shared().get_list();
    }

    struct InstanceBindingCallbacks
    {
        jsb_force_inline operator const GDExtensionInstanceBindingCallbacks* () const { return &callbacks_; }

        InstanceBindingCallbacks()
            : callbacks_ { create_callback, free_callback, reference_callback }
        {}

    private:
        static void* create_callback(void* p_token, void* p_instance)
        {
            if (const auto env = EnvironmentStore::get_shared().access(p_token))
            {
                if (auto ticket = env->get_binding_ticket(p_instance))
                    return memnew(std::shared_ptr<ObjectBindingTicket>(std::move(ticket)));
            }
            return nullptr;
        }

        static void free_callback(void* p_token, void* p_instance, void* p_binding)
        {
            auto* payload = static_cast<std::shared_ptr<ObjectBindingTicket>*>(p_binding);
            if (!payload) return;
            const auto ticket = *payload;
            memdelete(payload);
            if (const std::shared_ptr<Environment> env = EnvironmentStore::get_shared().access(p_token))
            {
                // must check before async, InstanceBindingCallback need to know whether the object should die or not if it's a ref-counted object.
                if (ticket->pointer == p_instance && env->verify_binding(ticket))
                {
                    // Note: Our pointer to the native Godot object is about to become invalid. We must IMMEDIATELY
                    //       remove this pointer/address from our data structures. It's not safe to post a message and
                    //       do this work on the environment's thread, because another Godot object may be allocated at
                    //       the same address before our message is handled. This is not hypothetical, it was observed
                    //       in practice several times.
                    env->free_object(p_instance, FinalizationType::None, ticket, true);
                }
            }
        }

        static GDExtensionBool reference_callback(void* p_token, void* p_binding, GDExtensionBool p_reference)
        {
            const auto* payload = static_cast<const std::shared_ptr<ObjectBindingTicket>*>(p_binding);
            if (!payload) return true;
            const auto ticket = *payload;
            if (const std::shared_ptr<Environment> env = EnvironmentStore::get_shared().access(p_token))
            {
                if (env->verify_binding(ticket) && env->add_async_call(
                    p_reference ? Environment::AsyncCall::TYPE_REF : Environment::AsyncCall::TYPE_DEREF,
                    ticket->pointer, ticket))
                {
                    //NOTE Always return false to avoid `delete` in godot unreference() call,
                    //     object_gc_callback would eventually delete the RefCounted Object.
                    return false;
                }
            }
            return true;
        }

        GDExtensionInstanceBindingCallbacks callbacks_;
    };

    namespace { InstanceBindingCallbacks gd_instance_binding_callbacks = {}; }

    namespace
    {
#if JSB_PRINT_GC_TIME
        uint64_t gc_ticks = 0;

        void OnPreGCCallback(v8::Isolate* isolate, v8::GCType type, v8::GCCallbackFlags flags)
        {
            if (const OS* os = OS::get_singleton())
            {
                gc_ticks = os->get_ticks_msec();
            }
        }

        void OnPostGCCallback(v8::Isolate* isolate, v8::GCType type, v8::GCCallbackFlags flags)
        {
            JSB_LOG(VeryVerbose, "v8 gc time %dms type:%d flags:%d",
                OS::get_singleton() ? OS::get_singleton()->get_ticks_msec() - gc_ticks : -1, type, flags);
        }
#endif

        void PromiseRejectCallback_(v8::PromiseRejectMessage message)
        {
            if (message.GetEvent() != v8::kPromiseRejectWithNoHandler)
            {
                return;
            }

            const v8::Local<v8::Promise> promise = message.GetPromise();
            v8::Isolate* isolate = promise->GetIsolate();

            const String str = impl::Helper::to_string_without_side_effect(isolate, message.GetValue());
            JSB_LOG(Error, "unhandled promise rejection: %s", str);
        }
    }

    Environment::Environment(const CreateParams& p_params)
        : thread_id_(p_params.thread_id)
        , runtime_owner_thread_(Thread::get_caller_id())
        , binding_epoch_([] { static std::atomic<uint64_t> next{0}; return ++next; }())
        , native_world_(NativeWorld::begin())
        , object_db_(p_params.initial_object_slots)
    {
        JSB_BENCHMARK_SCOPE(JSEnvironment, Construct);
        impl::GlobalInitialize::init();
        v8::Isolate::CreateParams create_params;
        create_params.array_buffer_allocator = &allocator_;
#if JSB_V8_CPPGC
        // old version:
        cpp_heap_ = v8::CppHeap::Create(impl::GlobalInitialize::get_platform(),
            v8::CppHeapCreateParams({}, v8::WrapperDescriptor(kWrapperTypeIndex, kWrapperInstanceIndex, kWrapperID)));
        // new version:
        // cpp_heap_ = v8::CppHeap::Create(impl::GlobalInitialize::get_platform(), v8::CppHeapCreateParams({}));
        create_params.cpp_heap = cpp_heap_.get();
#endif

        if (p_params.type == Type::Worker) flags_ |= EF_Worker;
        else if (p_params.type == Type::Shadow) flags_ |= EF_Shadow;

        isolate_ = v8::Isolate::New(create_params);
#if JSB_WITH_V8 && !JSB_WITH_WEB
        // Auto checkpoints run Promise jobs before a native Function::Call
        // unwinds. Only the engine's explicit owner checkpoint may run them.
        isolate_->SetMicrotasksPolicy(v8::MicrotasksPolicy::kExplicit);
#endif
        isolate_->SetData(kIsolateEmbedderData, this);
        isolate_->SetPromiseRejectCallback(PromiseRejectCallback_);
#if JSB_PRINT_GC_TIME
        isolate_->AddGCPrologueCallback(&OnPreGCCallback);
        isolate_->AddGCEpilogueCallback(&OnPostGCCallback);
#endif

        {
            v8::Isolate::Scope isolate_scope(isolate_);

            // create context
            {
                v8::HandleScope handle_scope(isolate_);

                for (int index = 0; index < Symbols::kNum; ++index)
                {
                    symbols_[index].Reset(isolate_, v8::Symbol::New(isolate_));
                }

                native_classes_.reserve(p_params.initial_class_slots);
                script_classes_.reserve(p_params.initial_script_slots);

                module_loaders_.insert("godot", memnew(GodotModuleLoader));
                module_loaders_.insert("godot-jsb", memnew(BridgeModuleLoader));

                JSB_BENCHMARK_SCOPE(JSRealm, Construct);

                const v8::Local<v8::Context> context = v8::Context::New(isolate_);
                const v8::Context::Scope context_scope(context);
                const v8::Local<v8::Object> global = context->Global();

                context->SetAlignedPointerInEmbedderData(kContextEmbedderData, this);
                context_.Reset(isolate_, context);
#if JSB_WITH_V8
                impl::install_reflect_set(context);
#endif

                // init module cache, and register the global 'require' function
                {
                    const v8::Local<v8::Object> cache_obj = v8::Object::New(isolate_);
                    const v8::Local<v8::Function> require_func = JSB_NEW_FUNCTION(context, Builtins::_require, {});
                    require_func->Set(context, jsb_name(this, cache), cache_obj).Check();
                    require_func->Set(context, impl::Helper::new_string_ascii(isolate_, "moduleId"), v8::String::Empty(isolate_)).Check();
                    global->Set(context, impl::Helper::new_string_ascii(isolate_, "require"), require_func).Check();
                    global->Set(context, impl::Helper::new_string_ascii(isolate_, "define"), JSB_NEW_FUNCTION(context, Builtins::_define, {})).Check();
                    module_cache_.init(isolate_, cache_obj);
                }

                internal::StringNames& names = internal::StringNames::get_singleton();

                // Populate StringNames replacement list so that classes can be lazily loaded by their exposed class name.
                if (internal::Settings::get_camel_case_bindings_enabled())
                {
                    // Lazy loading accepts every ClassDB class, including
                    // internal classes omitted from generated public types.
#if GODOT_4_6_OR_NEWER
                    LocalVector<StringName> registered_class_list;
                    ClassDB::get_class_list(registered_class_list);
#else
                    List<StringName> registered_class_list;
                    ClassDB::get_class_list(&registered_class_list);
#endif

                    for (auto it = registered_class_list.begin(); it != registered_class_list.end(); ++it)
                    {
                        String exposed_name = internal::NamingUtil::get_class_name(*it);

                        if (exposed_name != *it)
                        {
                            names.add_replacement(*it, exposed_name);
                        }
                    }

                    List<Engine::Singleton> singleton_list;
                    Engine::get_singleton()->get_singletons(&singleton_list);

                    for (auto it = singleton_list.begin(); it != singleton_list.end(); ++it)
                    {
                        String exposed_name = internal::NamingUtil::get_class_name(it->name);

                        if (exposed_name != it->name)
                        {
                            names.add_replacement(it->name, exposed_name);
                        }
                    }

                    Vector<String> reserved_words = GodotJSScriptLanguage::get_singleton()->get_reserved_words();

                    List<StringName> utility_function_list;
                    Variant::get_utility_function_list(&utility_function_list);

                    for (auto it = utility_function_list.begin(); it != utility_function_list.end(); ++it)
                    {
                        String exposed_name = internal::NamingUtil::get_member_name(*it);

                        if (reserved_words.find(exposed_name) >= 0)
                        {
                            exposed_name = internal::NamingUtil::get_member_name("godot_" + exposed_name);
                        }

                        if (exposed_name != *it)
                        {
                            names.add_replacement(*it, exposed_name);
                        }
                    }

                    const int constant_count = CoreConstants::get_global_constant_count();
                    for (int index = 0; index < constant_count; ++index)
                    {
                        const StringName enum_name = CoreConstants::get_global_constant_enum(index);
                        String exposed_name = internal::NamingUtil::get_class_name(enum_name);

                        if (reserved_words.find(exposed_name) >= 0)
                        {
                            exposed_name = internal::NamingUtil::get_member_name("godot_" + exposed_name);
                        }

                        if (exposed_name != enum_name)
                        {
                            names.add_replacement(enum_name, exposed_name);
                        }
                    }
                }

                Worker::register_(context, global);
                Essentials::register_(context, global);
                register_primitive_bindings(this);
            }

#if JSB_WITH_DEBUGGER
            debugger_ready_future_ = debugger_ready_promise_.get_future();
            //TODO call `start_debugger` at different stages for Editor/Game Runtimes.
#endif

            start_debugger(p_params.debugger_port);
        }
    }

    Environment::~Environment()
    {
        if (!runtime_released())
        {
            // Preserve the existing native embedding fallback. Web production
            // owners release explicitly; its fallback must never enter rt0 on
            // a foreign realm merely because a shared snapshot was last.
#if JSB_WITH_WEB
            jsb_check(is_runtime_owner_thread());
#endif
            if ((flags_ & EF_PreDispose) == 0)
            {
                JSB_LOG(Warning, "Environment is not disposed before destructing it %s", (uintptr_t) id());
                check_internal_state(); dispose();
            }
            release_runtime();
        }
        JSB_LOG(Verbose, "destructing Environment %s", (uintptr_t) id());
    }

    void Environment::release_runtime_on_owner()
    {
        if (runtime_released()) return;
        jsb_check(is_runtime_owner_thread());
        jsb_check((flags_ & EF_PostDispose) != 0);
#if JSB_WITH_WEB
        jsb_check(isolate_->handle_scope_depth() == 0);
#endif
        release_runtime();
    }

    void Environment::release_runtime()
    {
        if (runtime_released()) return;
        const auto owner_lease = weak_from_this().lock();
#if JSB_WITH_ESSENTIALS
        timer_tags_.tags.clear();
        timer_manager_.clear_all();
#endif

        for (IModuleResolver* resolver : module_resolvers_)
        {
            memdelete(resolver);
        }
        module_resolvers_.clear();
        if (async_module_manager_)
        {
            memdelete(async_module_manager_);
            async_module_manager_ = nullptr;
        }

        for (KeyValue<StringName, IModuleLoader*>& pair : module_loaders_)
        {
            memdelete(pair.value);
            pair.value = nullptr;
        }

        react_bridge_.reset(); engine_run_lease_.reset(); resource_scopes_.reset(); engine_host_operations_.reset();
        jsb_check(object_db_.size() == 0);
        string_name_cache_.clear();

        // cleanup all class templates (must do after objects cleaned up)
        native_classes_.clear();

        isolate_->Dispose();
        isolate_ = nullptr;

        variant_allocator_.drain();
        runtime_release_thread_.store(Thread::get_caller_id(), std::memory_order_relaxed);
        runtime_released_.store(true, std::memory_order_release);
    }

    ReactBridge& Environment::get_react_bridge()
    {
        check_internal_state();
        if (!react_bridge_) react_bridge_ = std::make_unique<ReactBridge>(this);
        return *react_bridge_;
    }

    EngineRunLease& Environment::get_engine_run_lease()
    {
        check_internal_state();
        if (!engine_run_lease_) engine_run_lease_ = std::make_unique<EngineRunLease>(this);
        return *engine_run_lease_;
    }

    ResourceScopes& Environment::get_resource_scopes()
    {
        check_internal_state();
        if (!resource_scopes_) resource_scopes_ = std::make_unique<ResourceScopes>(this);
        return *resource_scopes_;
    }

    EngineHostOperations& Environment::get_engine_host_operations()
    {
        check_internal_state();
        if (!engine_host_operations_) engine_host_operations_ = std::make_unique<EngineHostOperations>(this);
        return *engine_host_operations_;
    }

    void Environment::init()
    {
        // make_shared has completed enable_shared_from_this initialization.
        // Constructor publication would expose an empty/racing weak_this, and
        // a raw registry entry could outlive the last strong owner at teardown.
        EnvironmentStore::get_shared().add(shared_from_this());
        jsb::DefaultModuleResolver& resolver = this->add_module_resolver<jsb::DefaultModuleResolver>()
            .add_search_path(jsb::internal::Settings::get_jsb_out_res_path()) // default path of js source (results of compiled ts, at '.godot/GodotJS' by default)
            .add_search_path("res://") // use the root directory as custom lib path by default
            .add_search_path("res://node_modules") // so far, it's the only supported path for node_modules in GodotJS
        ;

        // load internal scripts (jsb.core, jsb.editor.main, jsb.editor.codegen)
        static constexpr char kRuntimeBundleFile[] = "jsb.runtime.bundle.js";
        jsb_ensuref(AMDModuleLoader::load_source(this, GodotJSProjectPreset::get_source_rt(kRuntimeBundleFile)) == OK,
            "the embedded '%s' not found, run 'scons' again to refresh all *.gen.cpp sources", kRuntimeBundleFile);
        static constexpr char kEditorBundleFile[] = "jsb.editor.bundle.js";
#ifdef TOOLS_ENABLED
        jsb_ensuref(AMDModuleLoader::load_source(this, GodotJSProjectPreset::get_source_ed(kEditorBundleFile)) == OK,
            "the embedded '%s' not found, run 'scons' again to refresh all *.gen.cpp sources", kEditorBundleFile);
#else
        // Users may consume editor APIs in codegen functions. However, we want to permit regular ES6 import syntax.
        // We provide a dummy module that can be imported (but not used) in runtime-only builds.
        static constexpr char kDummyModule[] = u8"(function(define){define('jsb.editor.codegen',[],function(){return{}})})";
        AMDModuleLoader::load_source(this, kDummyModule, sizeof(kDummyModule) - 1, kEditorBundleFile);
#endif

    }

    void Environment::dispose()
    {
        if (flags_ & EF_PreDispose) return;
        const auto disposal_lease = weak_from_this().lock();
        {
            // The final close and cross-thread transfer publication share this
            // short lock. No transfer payload can be enqueued after the drain.
            std::lock_guard<std::mutex> admission(native_transfer_admission_mutex_);
            if (native_cleanup_phase_.load() != 2) native_cleanup_phase_.store(3, std::memory_order_release);
        }
#if JSB_WITH_WEB
        Worker::finish_owned(this);
#endif
        JSB_LOG(Verbose, "disposing Environment %s", (uintptr_t) id());

        // Seal the shared binding while this context is still usable. The
        // callback only freezes facts; user cleanup ran at the pre-exit gate.
        seal_native_cleanup();
        native_cleanup_begin_.Reset(); native_cleanup_tick_.Reset(); native_cleanup_seal_.Reset();
        if (native_world_) native_world_->seal_environment(binding_epoch_);
        flags_ |= EF_PreDispose;
#if !JSB_WITH_WEB
        // Phase closure shares the publication lock. Both message buffers are
        // now immutable to senders; discard their RAII payloads on this owner.
        inbox_.swap().clear(); inbox_.swap().clear();
#endif
        // destroy context
        {
            v8::Isolate* isolate = this->isolate_;
            v8::Isolate::Scope isolate_scope(isolate);
            v8::HandleScope handle_scope(isolate);
            v8::Local<v8::Context> context = context_.Get(get_isolate());

            // Detach native signal thunks before clearing their JS callback
            // context. This performs no user React cleanup; launcher shutdown
            // owns that earlier lifecycle barrier.
            if (react_bridge_) react_bridge_->dispose();
            if (engine_run_lease_) engine_run_lease_->dispose();
            if (resource_scopes_) resource_scopes_->dispose();
            if (engine_host_operations_) engine_host_operations_->dispose();

            function_refs_.clear();
            while (!function_bank_.is_empty()) function_bank_.remove_last();
            // function_bank_.clear();

#if JSB_WITH_DEBUGGER
            debugger_.on_context_destroyed(context);
            debugger_.drop();
#endif
            context->SetAlignedPointerInEmbedderData(kContextEmbedderData, nullptr);

            module_cache_.deinit();
            context_.Reset();
        }

        while (!script_classes_.is_empty())
        {
            const ScriptClassID id = script_classes_.get_first_index();
            script_classes_.remove_at_checked(id);
        }

        for (int index = 0; index < Symbols::kNum; ++index)
        {
            symbols_[index].Reset();
        }

        exec_cleanup_async_calls();
        _on_gc_request();

        // Cleanup all objects by forcibly invoke all callbacks not invoked by v8.
        JSB_LOG(Verbose, "cleanup %d objects", object_db_.size());
        while (void* pointer = object_db_.try_get_first_pointer())
        {
            JSB_LOG(VeryVerbose, " - %s", (uintptr_t) pointer);
            free_object(pointer, FinalizationType::Default /* Force? */);
        }

        // Native Variant wrappers may outlive their JS reachability. Revoke
        // payload access, then drop this realm's own payload references without
        // mutating borrowed/shared Array or Dictionary contents.
        variant_allocator_.seal_payloads();
        variant_allocator_.drain();
        // A background native free can have retired its DB entry just before
        // dispose began. Reset every outstanding stable reference on this
        // owning thread, even if its release message arrives after this drain.
        for (auto& pair : binding_records_)
        {
            pair.second->active.store(false, std::memory_order_release);
            pair.second->reference.Reset();
            pair.second->gc_lease.reset();
        }
        binding_records_.clear();
        exec_cleanup_async_calls();
        flags_ |= EF_PostDispose;
        EnvironmentStore::get_shared().remove(this);
#if JSB_WITH_WEB
        // Shared ScriptInstances may retain this Environment after disposal.
        // Revoke entry cleanup now; physical Isolate release must still wait
        // for those references and must not be forced by this observation hook.
        jsbi_SealNativeEpoch(isolate_->rt());
#endif
    }

    void Environment::update(uint64_t p_delta_msecs)
    {
        if (native_cleanup_phase() != 0)
        {
            // The main exit gate publishes only an atomic request. This owner
            // performs its VM callbacks; ordinary timers/messages stay stopped.
            if (native_cleanup_phase() == 1 && has_native_cleanup()) tick_native_cleanup();
            else exec_cleanup_async_calls();
            return;
        }
#if JSB_WITH_ESSENTIALS
        const bool timers_ready = timer_manager_.tick(p_delta_msecs);
        if (timers_ready)
        {
            v8::Isolate::Scope isolate_scope(isolate_);
            v8::HandleScope handle_scope(isolate_);

            //TODO be able to handle the uncaught exceptions in env (instead of being swallowed in the timer invocation).
            //     we need to forward it to onerror (if the current env is the master of a worker)
            if (timer_manager_.invoke_timers(isolate_))
            {
                notify_microtasks_run();
            }
        }
#endif

        // handle messages from workers
#if JSB_WITH_WEB
        jsbi_FlushPendingWorkerMessages();
        Worker::reap_finished(this);
#else
        {
            std::vector<Message>& messages = inbox_.swap();
            if (!messages.empty())
            {
                v8::Isolate::Scope isolate_scope(isolate_);
                v8::HandleScope handle_scope(isolate_);
                const v8::Local<v8::Context> context = context_.Get(isolate_);
                v8::Context::Scope context_scope(context);

                for (const Message& message : messages)
                {
                    v8::HandleScope message_handle_scope(isolate_);
                    _on_worker_message(context, message);
                }
                messages.clear();
            }
        }
#endif

        exec_async_calls();

        // quickjs delayed the free op after all HandleScope left, we need to swap the free op list manually explicitly.
        // otherwise, object may leak until next evacuation of HandleScope.
#if JSB_WITH_QUICKJS || JSB_WITH_JAVASCRIPTCORE
        native_cleanup_checkpoint_ = true;
        isolate_->PerformMicrotaskCheckpoint();
        native_cleanup_checkpoint_ = false;
#elif JSB_WITH_V8 && !JSB_WITH_WEB
        {
            v8::Isolate::Scope isolate_scope(isolate_); v8::HandleScope handle_scope(isolate_);
            auto context = get_context(); v8::Context::Scope context_scope(context);
            flags_ &= ~EF_MicrotaskCheckpoint;
            native_cleanup_checkpoint_ = true;
            isolate_->PerformMicrotaskCheckpoint();
            native_cleanup_checkpoint_ = false;
        }
#else
        if (flags_ & EF_MicrotaskCheckpoint)
        {
            flags_ &= ~EF_MicrotaskCheckpoint;
            native_cleanup_checkpoint_ = true;
            isolate_->PerformMicrotaskCheckpoint();
            native_cleanup_checkpoint_ = false;
        }
#endif

#if JSB_WITH_DEBUGGER
        debugger_.update();
#endif
        variant_allocator_.drain();
    }

    // handle async calls (from InstanceBindingCallbacks)
    void Environment::exec_async_calls()
    {
#if JSB_THREADING
        std::vector<AsyncCall>& calls = async_calls_.swap();
        if (!calls.empty())
        {
            for (const AsyncCall& call : calls)
            {
                exec_async_call(call.type_, call.binding_, call.ticket_);
            }
            calls.clear();
        }
#endif
    }

    void Environment::exec_cleanup_async_calls()
    {
#if JSB_THREADING
        auto& calls = async_calls_.swap();
        for (const auto& call : calls)
        {
            if (call.type_ == AsyncCall::TYPE_TRANSFER_)
            {
                // Admission is closed. Release the payload without binding its
                // object or dispatching user ontransfer in a cleanup-only tick.
                native_cleanup_failed_ = true;
                continue;
            }
            exec_async_call(call.type_, call.binding_, call.ticket_);
        }
        calls.clear();
#endif
    }

    void Environment::exec_async_call(AsyncCall::Type p_type, void* p_binding, const std::shared_ptr<ObjectBindingTicket>& p_ticket)
    {
        switch (p_type)
        {
        case AsyncCall::TYPE_REF:       reference_object(p_binding, true, p_ticket); break;
        case AsyncCall::TYPE_DEREF:     reference_object(p_binding, false, p_ticket); break;
        case AsyncCall::TYPE_GC_FREE:
            free_object(p_binding, FinalizationType::Default, p_ticket);
            if (p_ticket && !p_ticket->active.load(std::memory_order_acquire)) release_binding_reference(p_ticket);
            break;
        case AsyncCall::TYPE_RELEASE_BINDING_REF:
        {
            // The native pointer was already atomically retired on its freeing
            // thread. Only JS handle disposal belongs to this environment.
            release_binding_reference(p_ticket);
            break;
        }
        case AsyncCall::TYPE_TRANSFER_:
            {
                //TODO need a better way to control lifetime of TransferData?
                TransferData* transfer_data = (TransferData*) p_binding;
                {
                    v8::Isolate::Scope isolate_scope(isolate_);
                    v8::HandleScope handle_scope(isolate_);
                    const v8::Local<v8::Context> context = context_.Get(isolate_);
                    const v8::Context::Scope context_scope(context);
                    _on_worker_transfer(context, transfer_data);
                }
                // The AsyncCall owns the payload through execution or discard.
            }
            break;
        case AsyncCall::TYPE_GC_REQUEST: _on_gc_request(); break;
        default: jsb_checkf(false, "unknown AsyncCall: %d", p_type); break;
        }
    }

    bool Environment::add_async_call(AsyncCall::Type p_type, void* p_binding, const std::shared_ptr<ObjectBindingTicket>& p_ticket)
    {
        AsyncCall call(p_type, p_binding, p_ticket);
        std::unique_lock<std::mutex> admission;
        if (p_type == AsyncCall::TYPE_TRANSFER_)
        {
            admission = std::unique_lock<std::mutex>(native_transfer_admission_mutex_);
            if (native_cleanup_phase() != 0) return false;
        }
#if JSB_THREADING
        if (Thread::get_caller_id() != thread_id_)
        {
            async_calls_.add(std::move(call));
            return true;
        }
#endif
        if (admission.owns_lock()) admission.unlock();
        exec_async_call(p_type, p_binding, p_ticket);
        return true;
    }

    void Environment::_on_worker_transfer(const v8::Local<v8::Context>& p_context, const TransferData* p_data)
    {
        if (native_cleanup_phase() != 0) return;
        jsb_check(p_data->source_worker_id);
        if (!object_db_.has_object(p_data->source_worker_id))
        {
            JSB_LOG(Error, "invalid worker");
            return;
        }

        //TODO 0. HOW TO HANDLE COMPLICATED SITUATIONS? SUCH AS NESTED OBJECTS?
        jsb_nop();

        {
            ThreadSafeForNodesScope node_safe_scope;
            transfer_in_bind(p_context, *p_data);
            transfer_in_apply_state(*p_data);
        }

        // call 'ontransfer'
        {
            ObjectHandleConstPtr handle = object_db_.try_get_object(p_data->source_worker_id);
            const v8::Local<v8::Object> worker = handle->binding->reference.Get(isolate_).As<v8::Object>();
            jsb_check(!worker.IsEmpty());
            handle = nullptr;

            v8::Local<v8::Value> transferred_obj;
            if (!TypeConvert::gd_var_to_js(isolate_, p_context, p_data->variant, transferred_obj) || transferred_obj.IsEmpty())
            {
                JSB_LOG(Error, "failed to convert object to JS");
                return;
            }

            v8::Local<v8::Value> callback;
            if (!worker->Get(p_context, jsb_name(this, ontransfer)).ToLocal(&callback) || !callback->IsFunction())
            {
                JSB_LOG(Error, "ontransfer is not a function");
                return;
            }

            const impl::TryCatch try_catch(isolate_);
            const v8::Local<v8::Function> call = callback.As<v8::Function>();
            const v8::MaybeLocal<v8::Value> rval = call->Call(p_context, v8::Undefined(isolate_), 1, &transferred_obj);
            jsb_unused(rval);
            if (try_catch.has_caught())
            {
                JSB_LOG(Error, "%s", BridgeHelper::get_exception(try_catch));
            }
        }
    }

#if !JSB_WITH_WEB
    void invoke_worker_callback_from_message(Environment* p_env, const v8::Local<v8::Context>& p_context, const v8::Local<v8::Function>& p_callback, const Message* p_message)
    {
        if (p_env->native_cleanup_phase() != 0) return;
        v8::Isolate *isolate = p_env->get_isolate();

        v8::Local<v8::Value> value;
        if (p_message)
        {
            const std::vector<TransferData>& transfers = p_message->get_transfers();
            ThreadSafeForNodesScope node_safe_scope;

            for (const auto& transfer : transfers)
            {
                v8::HandleScope transfer_bind_scope(isolate);
                p_env->transfer_in_bind(p_context, transfer);
            }

            for (const auto& transfer : transfers)
            {
                v8::HandleScope transfer_state_scope(isolate);
                p_env->transfer_in_apply_state(transfer);
            }

#if JSB_WITH_V8 || JSB_WITH_JAVASCRIPTCORE || JSB_WITH_QUICKJS
            Serialization::VariantDeserializerDelegate delegate(p_env, transfers);
            v8::ValueDeserializer deserializer(isolate, p_message->get_buffer().ptr(), p_message->get_buffer().size(), &delegate);
            delegate.SetSerializer(&deserializer);
#else
            v8::ValueDeserializer deserializer(isolate, p_message->get_buffer().ptr(), p_message->get_buffer().size());
#endif

            bool ok;
            if (!deserializer.ReadHeader(p_context).To(&ok) || !ok)
            {
                JSB_LOG(Error, "failed to parse message header");
                return;
            }

            if (!deserializer.ReadValue(p_context).ToLocal(&value))
            {
                JSB_LOG(Error, "failed to parse message value");
                return;
            }

#if !JSB_WITH_V8 && !JSB_WITH_JAVASCRIPTCORE && !JSB_WITH_QUICKJS
            // Restore Godot bindings from transfer markers.
            value = Worker::restore_transfer_markers(isolate, p_context, value, transfers);
#endif
        }

        const impl::TryCatch try_catch(isolate);
        const v8::MaybeLocal<v8::Value> rval = p_message
            ? p_callback->Call(p_context, v8::Undefined(isolate), 1, &value)
            : p_callback->Call(p_context, v8::Undefined(isolate), 0, nullptr);
        jsb_unused(rval);
        if (try_catch.has_caught())
        {
            JSB_LOG(Error, "%s", BridgeHelper::get_exception(try_catch));
        }
    }

    void Environment::_on_worker_message(const v8::Local<v8::Context>& p_context, const Message& p_message)
    {
        if (native_cleanup_phase() != 0) return;
        jsb_check(p_message.get_id());
        ObjectHandleConstPtr handle = object_db_.try_get_object(p_message.get_id());
        if (!handle)
        {
            JSB_LOG(Error, "invalid worker");
            return;
        }
        const v8::Local<v8::Object> obj = handle->binding->reference.Get(isolate_).As<v8::Object>();
        jsb_check(!obj.IsEmpty());
        handle = nullptr;

        v8::Local<v8::Value> callback;
        switch (p_message.get_type())
        {
        case Message::TYPE_MESSAGE:
            if (!obj->Get(p_context, jsb_name(this, onmessage)).ToLocal(&callback) || !callback->IsFunction())
            {
                JSB_LOG(Error, "onmessage is not a function");
                return;
            }
            invoke_worker_callback_from_message(this, p_context, callback.As<v8::Function>(), &p_message);
            break;
        case Message::TYPE_READY:
        {
            if (!obj->Get(p_context, jsb_name(this, onready)).ToLocal(&callback) || !callback->IsFunction())
            {
                JSB_LOG(Error, "onready is not a function");
                return;
            }
            invoke_worker_callback_from_message(this, p_context, callback.As<v8::Function>(), nullptr);
            break;
        }
        case Message::TYPE_ERROR:
            if (!obj->Get(p_context, jsb_name(this, onerror)).ToLocal(&callback) || !callback->IsFunction())
            {
                JSB_LOG(Error, "onerror is not a function");
                return;
            }
            invoke_worker_callback_from_message(this, p_context, callback.As<v8::Function>(), &p_message);
            break;
        default:
            JSB_LOG(Error, "unknown message type %d", p_message.get_type());
            return;
        }
    }
#endif

    std::shared_ptr<Environment> Environment::_access(void* p_runtime)
    {
        return EnvironmentStore::get_shared().access(p_runtime);
    }

    std::shared_ptr<Environment> Environment::_access()
    {
        return EnvironmentStore::get_shared().access();
    }

    NativeObjectID Environment::bind_godot_object(NativeClassID p_class_id, Object* p_pointer, const v8::Local<v8::Object>& p_object, bool p_js_owned_non_ref)
    {
        // handle the shadow instance created by asynchronous ResourceLoader
        if (ScriptInstance* si = p_pointer->get_script_instance(); si && !si->is_placeholder())
        {
            // to ensure the type of the script instance is GodotJSScriptInstanceBase
            if (si->get_language() == GodotJSScriptLanguage::get_singleton())
            {
                GodotJSScriptInstanceBase* script_instance = (GodotJSScriptInstanceBase*) si;
                if (script_instance->is_shadow())
                {
                    // need to strongly reference the owner object if it's RefCounted. we use Variant for simplicity
                    const Variant holder = p_pointer;
                    const Ref<GodotJSScript> script = script_instance->get_script();
                    jsb_check(script.is_valid());
                    JSB_LOG(Verbose, "displace a shadow script instance %s (%s)", (uintptr_t) p_pointer, script->get_path());
                    List<Pair<StringName, Variant>> state;
                    script_instance->get_property_state(state);
                    p_pointer->set_script_instance(nullptr);
                    ScriptInstance* new_script_instance = script->instance_create(p_object, p_pointer, false);
                    jsb_check(new_script_instance);
                    jsb_unused(new_script_instance);
                    GodotJSShadowScriptInstance::restore_state(p_pointer, state);
                    const NativeObjectID new_id = try_get_object_id(p_pointer);
                    jsb_check(new_id);
                    return new_id;
                }
            }
        }

        const auto previous_binding = get_binding_ticket(p_pointer);
        const bool replaces_collected_wrapper = previous_binding && previous_binding->reference.IsEmpty();
        // We need to increase the refcount because Godot Objects are bound as external pointer with a strong JS reference,
        // and unreference() will always be called on gc callbacks.
        int external_rc = 1;
        if (p_pointer->is_ref_counted())
        {
            RefCounted* ref_counted = (RefCounted*) p_pointer;
            if (!ref_counted->init_ref())
            {
                JSB_LOG(Error, "can not bind a dead object %d", (uintptr_t) p_pointer);
                return {};
            }
            // for a ref-counted object which instantiated by GodotJS, the external_rc will be 0.
            // then, the object will behave like a managed JS object.
            // otherwise, it will be strongly referenced in JS until all external references are released (unreference).
            // Godot reports only transitions across the last external owner,
            // not every native ref/unref. Also exclude the collected wrapper's
            // still-held native contribution until it is balanced below.
            const int wrapper_references = replaces_collected_wrapper ? 2 : 1;
            external_rc = ref_counted->get_reference_count() > wrapper_references ? 1 : 0;
        }
        const NativeObjectID object_id = bind_pointer(p_class_id, NativeClassType::GodotObject, (void*) p_pointer, p_object, external_rc, p_js_owned_non_ref);
        if (!object_id) return {};

        auto* previous_payload = static_cast<std::shared_ptr<ObjectBindingTicket>*>(p_pointer->get_instance_binding(this, nullptr));
        const auto current_ticket = get_binding_ticket(p_pointer);
        if (previous_payload && *previous_payload != current_ticket)
            p_pointer->free_instance_binding(this);
        if (replaces_collected_wrapper && previous_binding != current_ticket && p_pointer->is_ref_counted())
        {
            // The old wrapper's native reference is replaced by the newly
            // initialized one. Its late GC message must not release it again.
            static_cast<RefCounted*>(p_pointer)->unreference();
        }
        // Balance the retired wrapper while this Environment has no native
        // payload. Its threshold notification must not decrement the new
        // binding's already-computed external-owner state.
        p_pointer->get_instance_binding(this, gd_instance_binding_callbacks);
        return object_id;
    }

    NativeObjectID Environment::bind_pointer(NativeClassID p_class_id, NativeClassType::Type p_type, void* p_pointer, const v8::Local<v8::Object>& p_object, int p_external_rc, bool p_js_owned_non_ref)
    {
        check_internal_state();
        if (p_type == NativeClassType::GodotObject && native_world_
            && !native_world_->permits_binding(static_cast<Object*>(p_pointer)->get_instance_id(), binding_epoch_))
        {
            impl::Helper::throw_error(isolate_, "E_NATIVE_REBIND: foreign or quarantined native lifetime");
            return {};
        }
        if (p_type == NativeClassType::GodotObject && ReactBridge::is_owned(static_cast<Object*>(p_pointer))
            && !object_db_.has_object(p_pointer))
        {
            impl::Helper::throw_error(isolate_, "E_NATIVE_REBIND: an owned React Node cannot be bound by another environment");
            return {};
        }
        jsb_checkf(native_classes_.is_valid_index(p_class_id), "bad class_id");

        const auto previous_ticket = get_binding_ticket(p_pointer);
        ObjectHandlePtr handle;
        const NativeObjectID object_id = object_db_.add_object(p_pointer, &handle);
        if (!object_id || !handle)
        {
            impl::Helper::throw_error(isolate_, "E_NATIVE_REBIND: cannot replace an owned native lifetime");
            return {};
        }
        if (handle->binding)
        {
            const auto previous = handle->binding;
            if (!previous->reference.IsEmpty() && previous->reference.Get(isolate_) == p_object) return object_id;
            impl::Helper::throw_error(isolate_, "E_NATIVE_REBIND: cannot replace a live native wrapper");
            return {};
        }
        jsb_check(p_object->InternalFieldCount() == IF_ObjectFieldCount);
        jsb_check((uintptr_t) p_type % 2 == 0); // fake 2-byte alignment

        static int indices[]    = { IF_Pointer, IF_ClassType };
        void* internal_fields[] = { p_pointer,  (void*)(uintptr_t) p_type };
        p_object->SetAlignedPointerInInternalFields(IF_ObjectFieldCount, indices, internal_fields);

        handle->class_id = p_class_id;
        handle->binding = std::make_shared<ObjectBindingTicket>();
        if (previous_ticket && !previous_ticket->active.load(std::memory_order_acquire) && !previous_ticket->gc_lease)
            binding_records_.erase(previous_ticket->generation);
        const auto ticket = handle->binding;
        ticket->pointer = p_pointer;
        ticket->id = object_id;
        ticket->environment_epoch = binding_epoch_;
        ticket->generation = ++next_binding_generation_;
        ticket->godot_object = p_type == NativeClassType::GodotObject;
        if (ticket->godot_object) ticket->godot_id = static_cast<Object*>(p_pointer)->get_instance_id();
        binding_records_[ticket->generation] = ticket;
        handle->js_owned_non_ref_ = p_js_owned_non_ref;
        if (p_js_owned_non_ref && ticket->godot_object && native_world_)
            native_world_->note_creator(ticket->godot_id, binding_epoch_);
#if JSB_DEBUG
        handle->pointer = p_pointer;
#endif

        jsb_v8_check(native_classes_.get_value(p_class_id).type == p_type);
        ticket->reference.Reset(isolate_, p_object);
        if (p_external_rc == 0)
        {
            ticket->reference.SetWeak(static_cast<void*>(ticket.get()), &object_gc_callback, v8::WeakCallbackType::kInternalFields);
        }
        else
        {
            jsb_check(p_external_rc > 0);
            handle->ref_count_ = p_external_rc;
        }
        JSB_LOG(VeryVerbose, "bind object class:%s(%d) addr:%d id:%d",
            (String) native_classes_.get_value(p_class_id).name, p_class_id,
            (uintptr_t) p_pointer, object_id);
        return object_id;
    }

    void Environment::mark_as_persistent_object(void* p_pointer)
    {
        if (!persistent_objects_.has(p_pointer))
        {
            persistent_objects_.insert(p_pointer);
            reference_object(p_pointer, true);
            return;
        }
        JSB_LOG(Error, "duplicate adding persistent object: %d", (uintptr_t) p_pointer);
    }

    void* Environment::get_verified_object(const v8::Local<v8::Object>& p_obj, NativeClassType::Type p_type) const
    {
        if (!TypeConvert::is_object(p_obj, p_type))
        {
            return nullptr;
        }
        void* pointer = p_obj->GetAlignedPointerFromInternalField(IF_Pointer);
        return verify_object(pointer, p_obj) ? pointer : nullptr;
    }

    std::shared_ptr<ObjectBindingTicket> Environment::get_binding_ticket(void* p_pointer) const
    {
        const ObjectHandleConstPtr handle = object_db_.try_get_object(p_pointer);
        return handle ? handle->binding : std::shared_ptr<ObjectBindingTicket>();
    }

    bool Environment::verify_binding(const std::shared_ptr<ObjectBindingTicket>& p_ticket) const
    {
        if (!p_ticket || p_ticket->environment_epoch != binding_epoch_ || !p_ticket->active.load(std::memory_order_acquire)) return false;
        const ObjectHandleConstPtr handle = object_db_.try_get_object(p_ticket->id);
        return handle && handle->binding == p_ticket;
    }

    bool Environment::verify_object(void* p_pointer, const v8::Local<v8::Object>& p_wrapper) const
    {
        check_internal_state();
        if (!p_pointer || p_wrapper.IsEmpty()) return false;
        const auto ticket = get_binding_ticket(p_pointer);
        if (!verify_binding(ticket) || ticket->reference.IsEmpty()) return false;
        if (ticket->godot_object && compat::ObjectDB::get_instance(ticket->godot_id) != p_pointer) return false;
        return ticket->reference.Get(isolate_) == p_wrapper;
    }

    void Environment::release_binding_reference(const std::shared_ptr<ObjectBindingTicket>& p_ticket)
    {
        check_internal_state();
        if (!p_ticket || p_ticket->environment_epoch != binding_epoch_) return;
        p_ticket->reference.Reset();
        // Keep records awaiting V8's second pass discoverable by dispose().
        // Otherwise a canceled second pass could strand the self-owned lease.
        if (!p_ticket->active.load(std::memory_order_acquire) && !p_ticket->gc_lease)
            binding_records_.erase(p_ticket->generation);
    }

    bool Environment::reference_object(void* p_pointer, bool p_is_inc, const std::shared_ptr<ObjectBindingTicket>& p_ticket)
    {
        check_internal_state();
        const ObjectHandlePtr object_handle = object_db_.try_get_object(p_pointer);
        if (jsb_unlikely(!object_handle || (p_ticket && object_handle->binding != p_ticket)))
        {
            JSB_LOG(Verbose, "UNEXPECTED bad pointer %d", (uintptr_t) p_pointer);
            return false;
        }

        // must not be a valuetype object
        // jsb_check(native_classes_.get_value(object_handle->class_id).type != NativeClassType::GodotPrimitive);

        // adding references
        if (p_is_inc)
        {
            if (object_handle->ref_count_ == 0)
            {
                // A first-pass GC callback may already have reset `ref_` while second-pass free
                // is still pending. Treat this as a stale/dead binding instead of crashing.
                if (jsb_unlikely(!object_handle->binding || object_handle->binding->reference.IsEmpty()))
                {
                    JSB_LOG(Warning, "UNEXPECTED inc reference on dead value %d", (uintptr_t) p_pointer);
                    return false;
                }
                object_handle->binding->reference.ClearWeak();
            }
            ++object_handle->ref_count_;
            return true;
        }

        // removing references
        if (jsb_unlikely(!object_handle->binding || object_handle->binding->reference.IsEmpty()))
        {
            JSB_LOG(Warning, "UNEXPECTED dec reference on dead value %d", (uintptr_t) p_pointer);
            return false;
        }

        jsb_check(object_handle->ref_count_ > 0);

        --object_handle->ref_count_;
        if (object_handle->ref_count_ == 0)
        {
            object_handle->binding->reference.SetWeak(static_cast<void*>(object_handle->binding.get()), &object_gc_callback, v8::WeakCallbackType::kInternalFields);
        }
        return true;
    }

    // jsb_force_inline static void clear_internal_field(v8::Isolate* isolate, const v8::Global<v8::Object>& p_obj)
    // {
    //     v8::HandleScope handle_scope(isolate);
    //     const v8::Local<v8::Object> obj = p_obj.Get(isolate);
    //     obj->SetAlignedPointerInInternalField(IF_Pointer, nullptr);
    // }

    // the only case `free_object` called from background threads is when it's called from InstanceBindingCallbacks::free_callback
    // in this case, the only modified state is object_db_ (p_finalize is FinalizationType::None)
    // ---
    // whether the ObjectHandlePtr lock satisfies the requirement of thread safety is still unknown
    void Environment::free_object(void* p_pointer, FinalizationType p_finalize, const std::shared_ptr<ObjectBindingTicket>& p_ticket, bool p_native_free)
    {
        if (p_finalize != FinalizationType::None)
        {
            check_internal_state();
        }
        ObjectHandlePtr object_handle = object_db_.try_get_object(p_pointer);

        // avoid crash in the situation that `InstanceBindingCallbacks::free_callback` is called before JS object gc callback is called,
        // which makes the pointer already erased in `object_gc_callback`
        if (jsb_unlikely(!object_handle || (p_ticket && object_handle->binding != p_ticket)))
        {
            return;
        }

#if JSB_DEBUG
        jsb_check(object_handle->pointer == p_pointer);
#endif
        const NativeClassID class_id = object_handle->class_id;
        const bool js_owned_non_ref = object_handle->js_owned_non_ref_;
        const auto ticket = object_handle->binding;
        if (p_native_free && ticket && ticket->godot_object && native_world_
            && !compat::ObjectDB::get_instance(ticket->godot_id))
            native_world_->confirm_retired(ticket->godot_id);

        // erase from ObjectDB before clearing the ref to avoid exposing a transient state
        // with an empty `ref_` in the ObjectDB, which can race with reference callbacks.
        const ObjectDB::RemovedIdentity removed = object_db_.remove_object_and_take_identity(object_handle, p_pointer);
        // remove_object_and_take_identity has already released the DB lock.
        // Background free callbacks only enqueue stable, revisioned data.
        if (removed.react_owner_token && react_bridge_)
            react_bridge_->notify_removed(removed.id, removed.react_owner_token, removed.react_object_id, removed.expected_release, removed.retirement_batch);

        if (!is_caller_thread())
        {
            // Reset may touch engine-specific JS handle registries. The stable
            // ticket stays in binding_records_ until owner-thread cleanup.
            add_async_call(AsyncCall::TYPE_RELEASE_BINDING_REF, nullptr, ticket);
        }
        else release_binding_reference(ticket);

        if (ticket && ticket->godot_object && !p_native_free)
        {
            // A surviving engine-owned object must not retain an obsolete
            // Environment binding (including when that Environment is gone).
            static_cast<Object*>(p_pointer)->free_instance_binding(this);
        }

        if (p_finalize != FinalizationType::None)
        {
            const NativeClassInfo& class_info = native_classes_.get_value(class_id);
            const bool is_persistent = persistent_objects_.erase(p_pointer);

            JSB_LOG(VeryVerbose, "free_object class:%s(%d) addr:%d",
                (String) class_info.name, class_id,
                (uintptr_t) p_pointer);

            FinalizationType finalize_type = is_persistent ? FinalizationType::None : p_finalize;
            if (finalize_type != FinalizationType::None && class_info.type == NativeClassType::GodotObject)
            {
                const Object* godot_object = static_cast<const Object*>(p_pointer);
                // A wrapper retained by another Environment does not own a
                // React lifetime claimed elsewhere. Its GC may only unbind it.
                const bool foreign_react_owner = !removed.react_owner_token && ReactBridge::protects_structure(const_cast<Object*>(godot_object));
                const bool native_claim_guard = ticket && native_world_ && native_world_->suppress_finalization(ticket->godot_id, binding_epoch_);
                if (foreign_react_owner || native_claim_guard || (!godot_object->is_ref_counted() && !js_owned_non_ref))
                {
                    finalize_type = FinalizationType::None;
                }
            }

            //NOTE Godot will call Object::_predelete to post a notification NOTIFICATION_PREDELETE which finally call `ScriptInstance::callp`
            class_info.finalizer(this, p_pointer, finalize_type);
            if (ticket && ticket->godot_object && native_world_ && !compat::ObjectDB::get_instance(ticket->godot_id))
                native_world_->confirm_retired(ticket->godot_id);
        }
        else
        {
            jsb_check(!persistent_objects_.has(p_pointer));
            JSB_LOG(VeryVerbose, "(skip) free_object class_id:%d addr:%d", class_id, (uintptr_t) p_pointer);
        }
    }

    void Environment::start_debugger(uint16_t p_port)
    {
#if JSB_WITH_DEBUGGER
        JSB_HANDLE_SCOPE(isolate_);

        debugger_.init(isolate_, p_port);
        debugger_.on_context_created(context_.Get(isolate_));
#endif
    }

    void Environment::get_statistics(Statistics& r_stats) const
    {
        check_internal_state();
        impl::Helper::get_statistics(isolate_, r_stats.custom_fields);

        r_stats.objects = object_db_.size();
        r_stats.native_classes = native_classes_.size();
        r_stats.script_classes = script_classes_.size();
        r_stats.cached_string_names = string_name_cache_.size();
        r_stats.persistent_objects = persistent_objects_.size();
        r_stats.allocated_variants = variant_allocator_.get_allocated_num();
    }

    ObjectCacheID Environment::get_cached_function(const v8::Local<v8::Function>& p_func)
    {
        v8::Isolate* isolate = get_isolate();
        const auto& it = function_refs_.find(TWeakRef(isolate, p_func));
        if (it != function_refs_.end())
        {
            const ObjectCacheID callback_id = it->second;
            TStrongRef<v8::Function>& strong_ref = function_bank_.get_value(callback_id);
            strong_ref.ref();
            return callback_id;
        }
        const ObjectCacheID new_id = function_bank_.add(TStrongRef(isolate, p_func));
        function_refs_.insert(std::pair(TWeakRef(isolate, p_func), new_id));
        return new_id;
    }

    void Environment::scan_external_changes()
    {
        check_internal_state();
        Vector<StringName> requested_modules;
        for (const KeyValue<StringName, JavaScriptModule*>& kv : module_cache_.modules_)
        {
            JavaScriptModule* module = kv.value;
            // skip script modules which are managed by the godot editor
            if (module->script_class_id) continue;
            if (module->mark_as_reloading())
            {
                requested_modules.append(module->id);
            }
        }

        for (const StringName& id : requested_modules)
        {
            JSB_LOG(Verbose, "changed module check: %s", id);
            load(id);
        }
    }

    ModuleReloadResult::Type Environment::mark_as_reloading(const StringName& p_name)
    {
        check_internal_state();
        if (JavaScriptModule* module = module_cache_.find(p_name))
        {
            jsb_check(!module->source_info.source_filepath.is_empty());
            if (module->is_reloading() || module->mark_as_reloading())
            {
                return ModuleReloadResult::Requested;
            }
            return ModuleReloadResult::NoChanges;
        }
        return ModuleReloadResult::NoSuchModule;
    }

    JavaScriptModule* Environment::_load_module(const String& p_parent_id, const String& p_module_id)
    {
        JSB_BENCHMARK_SCOPE(JSRealm, _load_module);

        JavaScriptModule* resolved_module = module_cache_.find(p_module_id);
        if (resolved_module && !resolved_module->is_reloading())
        {
            return resolved_module;
        }

        v8::Isolate* isolate = this->isolate_;
        v8::Local<v8::Context> context = context_.Get(isolate);

        jsb_check(isolate->GetCurrentContext().IsEmpty() || context == context_.Get(isolate));
        // find loader with the module id
        if (IModuleLoader* loader = this->find_module_loader(p_module_id))
        {
            jsb_checkf(!resolved_module, "module loader does not support reloading");
            JavaScriptModule& module = module_cache_.insert(isolate, context, p_module_id, false, false);

            //NOTE the loader should throw error if failed
            if (!loader->load(this, module))
            {
                return nullptr;
            }

            module.on_load(isolate, context);
            return &module;
        }

        // try resolve the module id
        String normalized_id;
        const bool is_relative_module_id = p_module_id.begins_with("./") || p_module_id.begins_with("../");
        const bool is_absolute_module_id = internal::PathUtil::is_absolute_path(p_module_id);
        if (is_relative_module_id)
        {
            const String combined_id = internal::PathUtil::combine(internal::PathUtil::dirname(p_parent_id), p_module_id);
            if (internal::PathUtil::extract(combined_id, normalized_id) != OK || normalized_id.is_empty())
            {
                jsb_throw(isolate, "bad path");
                return nullptr;
            }
        }
        else
        {
            normalized_id = p_module_id;
        }

        // init source module
        ModuleSourceInfo source_info;
        IModuleResolver* resolver = nullptr;

        // Resolve bare specifiers against parent-relative node_modules chains first.
        // This mirrors Node-like lookup and supports non-hoisted pnpm/yarn layouts.
        if (!is_relative_module_id && !is_absolute_module_id && p_parent_id.begins_with("res://"))
        {
            auto get_parent_lookup_dir = [](const String& p_dir) -> String
            {
                if (p_dir == "res://")
                {
                    return String();
                }
                const String parent_dir = internal::PathUtil::dirname(p_dir);
                if (parent_dir == "res:/")
                {
                    return String("res://");
                }
                return parent_dir;
            };

            for (String lookup_dir = internal::PathUtil::dirname(p_parent_id); !lookup_dir.is_empty(); lookup_dir = get_parent_lookup_dir(lookup_dir))
            {
                if (!lookup_dir.begins_with("res://"))
                {
                    break;
                }

                String candidate_id;
                if (internal::PathUtil::extract(internal::PathUtil::combine(lookup_dir, "node_modules", normalized_id), candidate_id) != OK || candidate_id.is_empty())
                {
                    continue;
                }

                if ((resolver = this->find_module_resolver(candidate_id, source_info)))
                {
                    normalized_id = candidate_id;
                    break;
                }
            }

        }

        if (!resolver)
        {
            resolver = this->find_module_resolver(normalized_id, source_info);
        }

        if (resolver)
        {
            const StringName module_id = source_info.source_filepath;

            // check again with the resolved module_id
            resolved_module = module_cache_.find(module_id);

            v8::Local<v8::Object> module_obj;

            // supported module properties: id, filename, cache, loaded, exports, children
            if (resolved_module)
            {
                if (resolved_module->is_reloading())
                {
                    jsb_check(resolved_module->id == module_id);
                    jsb_check(resolved_module->source_info.source_filepath == source_info.source_filepath);

                    JSB_LOG(VeryVerbose, "reload module %s", module_id);
                    ScriptClassInfo::revoke_runtime_methods(this, *resolved_module);
                    resolved_module->mark_as_reloaded();
                    if (!resolver->load(this, source_info.source_filepath, *resolved_module))
                    {
                        return nullptr;
                    }

                    const impl::TryCatch try_catch_run(isolate);
                    v8::HandleScope parse_scope(isolate);
                    ScriptClassInfo::_parse_script_class(context, *resolved_module);
                    if (try_catch_run.has_caught())
                    {
                        JSB_LOG(Error, "something wrong when parsing '%s'\n%s", module_id, BridgeHelper::get_exception(try_catch_run));
                    }
                }

                module_obj = resolved_module->module.Get(isolate);
            }
            else
            {
                JSB_LOG(Verbose, "instantiating module %s", module_id);
                JavaScriptModule& module = module_cache_.insert(isolate, context, module_id, true, false);
                v8::Local<v8::Object> exports_obj = v8::Object::New(isolate);

                // init the new module obj
                module_obj = module.module.Get(isolate);
                module_obj->Set(context, jsb_name(this, children), v8::Array::New(isolate)).Check();
                module_obj->Set(context, jsb_name(this, exports), exports_obj).Check();
                module.source_info = source_info;
                module.exports.Reset(isolate, exports_obj);

                //NOTE the resolver should throw error if failed
                //NOTE module.filename should be set in `resolve.load`
                if (!resolver->load(this, source_info.source_filepath, module))
                {
                    return nullptr;
                }

                module.on_load(isolate, context);
                {
                    const impl::TryCatch try_catch_run(isolate);
                    {
                        v8::HandleScope parse_scope(isolate);
                        ScriptClassInfo::_parse_script_class(context, module);
                    }
                    if (try_catch_run.has_caught())
                    {
                        JSB_LOG(Error, "something wrong when parsing '%s'\n%s", module_id, BridgeHelper::get_exception(try_catch_run));
                    }
                }

                resolved_module = &module;
            }

            // build the module tree
            if (!p_parent_id.is_empty())
            {
                if (const JavaScriptModule* parent_ptr = module_cache_.find(p_parent_id))
                {
                    const v8::Local<v8::Object> parent_module = parent_ptr->module.Get(isolate);
                    if (v8::Local<v8::Value> temp; parent_module->Get(context, jsb_name(this, children)).ToLocal(&temp) && temp->IsArray())
                    {
                        const v8::Local<v8::Array> children = temp.As<v8::Array>();
                        const uint32_t children_num = children->Length();
                        children->Set(context, children_num, module_obj).Check();
                    }
                    else
                    {
                        JSB_LOG(Error, "can not access children on '%s'", p_parent_id);
                    }
                }
                else
                {
                    JSB_LOG(Warning, "parent module not found with the name '%s'", p_parent_id);
                }
            }

            return resolved_module;
        }

        impl::Helper::throw_error(isolate, jsb_format("unknown module: %s", normalized_id));
        return nullptr;
    }

    NativeObjectID Environment::crossbind(Object* p_this, ScriptClassID p_class_id, const Variant** p_args, int p_argcount)
    {
        this->check_internal_state();
        v8::Isolate* isolate = get_isolate();
        v8::Isolate::Scope isolate_scope(isolate);
        v8::HandleScope handle_scope(isolate);
        v8::Local<v8::Context> context = context_.Get(isolate);
        v8::Context::Scope context_scope(context);

        // Can occur at runtime if object.set_script(...) is used, or in the editor due to hot-reloading etc.
        if (const NativeObjectID object_id = this->try_get_object_id(p_this))
        {
            if (ReactBridge::is_owned(p_this))
            {
                impl::Helper::throw_error(isolate, "E_NATIVE_REBIND: owned React hosts cannot be hot-rebound");
                return {};
            }
            JSB_LOG(Verbose, "crossbinding on previously bound object %d (addr:%d), rebind it to script class %d", object_id, (uintptr_t) p_this, p_class_id);

            //TODO may not work in this way
            _rebind(isolate, context, p_this, p_class_id);
            return object_id;
        }

        StringName js_class_name;
        v8::Local<v8::Object> class_obj;

        {
            const ScriptClassInfoPtr class_info = this->get_script_class(p_class_id);
            js_class_name = class_info->js_class_name;
            class_obj = class_info->js_class.Get(isolate);
            JSB_LOG(VeryVerbose, "crossbind %s %s(%d) %d", class_info->js_class_name, class_info->native_class_name, class_info->native_class_id, (uintptr_t) p_this);
            jsb_check(!class_obj->IsNullOrUndefined());
        }

        v8::Local<v8::Array> arguments = v8::Array::New(isolate, p_argcount);

        for (int index = 0; index < p_argcount; ++index)
        {
            v8::Local<v8::Value> argument;

            if (TypeConvert::gd_var_to_js(isolate, context, *p_args[index], argument))
            {
                arguments->Set(context, index, argument);
            }
            else
            {
                JSB_LOG(Error,
                    "failed to convert constructor argument %d for '%s' (%s)",
                    index,
                    js_class_name,
                    Variant::get_type_name((*p_args[index]).get_type()));
                return {};
            }
        }

        const impl::TryCatch try_catch_run(isolate);

        v8::Local<v8::Value> class_prototype = class_obj->Get(context, jsb_name(this, prototype)).ToLocalChecked();
        v8::Local<v8::Function> new_target = impl::Helper::new_noop_constructor(isolate_, context);
        new_target->Set(context, jsb_name(this, prototype), class_prototype).Check();
        new_target->Set(context, jsb_symbol(this, ConstructorBindObject), v8::External::New(isolate, p_this)).Check();

        v8::Local<v8::Object> reflect = context->Global()->Get(context, jsb_name(this, Reflect)).ToLocalChecked().As<v8::Object>();
        v8::Local<v8::Function> reflect_construct = reflect->Get(context, jsb_name(this, construct)).ToLocalChecked().As<v8::Function>();
        v8::Local<v8::Value> reflect_args[] = {
                class_obj,
                arguments,
                new_target
        };

        v8::MaybeLocal<v8::Value> constructed_value = reflect_construct->Call(context, reflect, 3, reflect_args);

        if (try_catch_run.has_caught())
        {
            JSB_LOG(Error, "something went wrong when constructing '%s'\n%s", js_class_name, BridgeHelper::get_exception(try_catch_run));
            return {};
        }

        jsb_check(!constructed_value.IsEmpty());
        v8::Local<v8::Value> instance;
        if (!constructed_value.ToLocal(&instance) || !instance->IsObject())
        {
            JSB_LOG(Error, "bad instance '%s", js_class_name);
            return {};
        }

        const NativeObjectID bound_object_id = this->try_get_object_id(p_this);
        if (!bound_object_id)
        {
            JSB_LOG(Error, "constructed '%s' but did not bind native object %d", js_class_name, (uintptr_t) p_this);
        }
#if JSB_WITH_JAVASCRIPTCORE
        else
        {
            _rebind(isolate, context, p_this, p_class_id);
        }
#endif
        return bound_object_id;
    }

    void Environment::rebind(Object *p_this, ScriptClassID p_class_id)
    {
        ERR_FAIL_COND_MSG(ReactBridge::is_owned(p_this), "E_NATIVE_REBIND: owned React hosts cannot be hot-rebound");
        //TODO a dirty but approaching solution for hot-reloading
        this->check_internal_state();
        v8::Isolate* isolate = get_isolate();
        v8::HandleScope handle_scope(isolate);
        v8::Local<v8::Context> context = context_.Get(isolate);
        v8::Context::Scope context_scope(context);

        _rebind(isolate, context, p_this, p_class_id);
    }

    void Environment::_rebind(v8::Isolate* isolate, const v8::Local<v8::Context> context, Object *p_this, ScriptClassID p_class_id)
    {
        ERR_FAIL_COND_MSG(ReactBridge::is_owned(p_this), "E_NATIVE_REBIND: owned React hosts cannot be hot-rebound");
        const std::shared_ptr<ObjectBindingTicket> runtime_ticket = get_binding_ticket(p_this);
        const uint64_t runtime_generation = next_runtime_script_identity();
        // A prototype getter/trap can re-enter rebind and publish another
        // generation before this operation changes the prototype again. Cover
        // all exits so that final combination cannot retain a ready identity.
        struct RuntimeRebindGenerationScope {
            std::shared_ptr<ObjectBindingTicket> ticket;
            uint64_t generation;
            ~RuntimeRebindGenerationScope() {
                if (ticket && ticket->runtime_script_generation != generation) ticket->runtime_script_ready = false;
            }
        } runtime_generation_scope{runtime_ticket, runtime_generation};
        if (runtime_ticket) {
            runtime_ticket->runtime_script_ready = false;
            runtime_ticket->runtime_script_generation = runtime_generation;
        }
        //TODO a dirty but approaching solution for hot-reloading
        v8::Local<v8::Object> instance;
        if (!this->try_get_object(p_this, instance))
        {
            JSB_LOG(Fatal, "bad instance");
            return;
        }

        v8::Local<v8::Object> class_obj;
        {
            const ScriptClassInfoPtr class_info = this->find_script_class(p_class_id);
            if (!class_info) return;
            class_obj = class_info->js_class.Get(isolate);
        }
        // A prototype trap may call back into the environment; never retain an
        // SArray address scope while invoking it.
        const impl::TryCatch try_catch(isolate);
        v8::Local<v8::Value> prototype;
        if (class_obj.IsEmpty() || !class_obj->Get(context, jsb_name(this, prototype)).ToLocal(&prototype)
            || !prototype->IsObject()) return;
        jsb_check(instance->IsObject());
        const v8::Maybe<bool> rebound = instance->SetPrototype(context, prototype);
        if (rebound.IsNothing() || !rebound.FromMaybe(false))
        {
            if (try_catch.has_caught())
            {
                JSB_LOG(Warning, "something wrong\n%s", BridgeHelper::get_exception(try_catch));
            }
        }
        else if (runtime_ticket && verify_binding(runtime_ticket) && runtime_generation != 0
            && runtime_ticket->runtime_script_generation == runtime_generation) {
            runtime_ticket->runtime_bound_class_id = p_class_id;
            runtime_ticket->runtime_script_ready = true;
        }
    }

    void Environment::_execute_class_post_bind(const StringName& p_class_name, const v8::Local<v8::Function>& p_class)
    {
        const JavaScriptModule& typeloader = *this->get_module_cache().find(jsb_string_name(godot_typeloader));
        const v8::Local<v8::Value> typeloader_exports = typeloader.exports.Get(this->get_isolate());
        jsb_check(!typeloader_exports.IsEmpty() && typeloader_exports->IsObject());
        const v8::Local<v8::Context> context = context_.Get(isolate_);
        const v8::Local<v8::Value> post_bind_val = typeloader_exports.As<v8::Object>()->Get(context, jsb_name(this, godot_postbind)).ToLocalChecked();
        jsb_check(!post_bind_val.IsEmpty() && post_bind_val->IsFunction());
        const v8::Local<v8::Function> post_bind = post_bind_val.As<v8::Function>();
        v8::Local<v8::Value> argv[] = { this->get_string_value(p_class_name), p_class };
        v8::MaybeLocal<v8::Value> rval = post_bind->Call(context, v8::Undefined(isolate_), std::size(argv), argv);
        jsb_unused(rval);
        jsb_check(rval.ToLocalChecked()->IsUndefined());
    }

    void Environment::_execute_deferred()
    {
        jsb_check(!_execution_deferred);

        if (deferred_class_post_binds_.is_empty())
        {
            return;
        }

        for (const auto& pair : deferred_class_post_binds_)
        {
            _execute_class_post_bind(pair.first, pair.second);
        }

        deferred_class_post_binds_.clear();
    }

    v8::Local<v8::Function> Environment::_new_require_func(const String& p_module_id, bool p_expose_main)
    {
        const v8::Local<v8::Context> context = context_.Get(isolate_);
        const v8::Local<v8::String> module_id = impl::Helper::new_string(isolate_, p_module_id);
        const v8::Local<v8::Function> require = JSB_NEW_FUNCTION(context, Builtins::_require, /* magic: module_id */ module_id);
        if (p_expose_main)
        {
            if (v8::Local<v8::Object> main_module; _get_main_module(&main_module))
            {
                require->Set(context, jsb_name(this, main), main_module).Check();
            }
            else
            {
                JSB_LOG(Log, "%s: require.main is not set due to main module not available", p_module_id);
                require->Set(context, jsb_name(this, main), v8::Undefined(isolate_)).Check();
            }
        }
        require->Set(context, jsb_name(this, cache), module_cache_.get_cache(isolate_)).Check();
        return require;
    }


    Error Environment::load(const String& p_name, JavaScriptModule** r_module)
    {
        JSB_BENCHMARK_SCOPE(JSRealm, load);
        this->check_internal_state();

#if JSB_WITH_DEBUGGER
        static const auto debugger_connection_pool_duration = std::chrono::milliseconds(50);

        if (wait_for_debugger_)
        {
            JSB_LOG(Log, "Waiting for debugger to be ready...");

            do
            {
                debugger_.update(); // process incoming debugger connections

                std::future_status status = debugger_ready_future_.wait_for(debugger_connection_pool_duration);

                if (status == std::future_status::ready)
                {
                    break;
                }
            } while (wait_for_debugger_);
        }
#endif

        v8::Isolate* isolate = get_isolate();
        v8::Isolate::Scope isolate_scope(isolate);
        v8::HandleScope handle_scope(isolate);
        v8::Local<v8::Context> context = context_.Get(isolate);
        v8::Context::Scope context_scope(context);

        const impl::TryCatch try_catch_run(isolate);
        JavaScriptModule* module = _load_module("", p_name);
        if (r_module)
        {
            *r_module = module;
        }

        // no exception should be thrown if module loaded successfully
        if (try_catch_run.has_caught())
        {
            JSB_LOG(Warning, "something went wrong on loading '%s'\n%s", p_name, BridgeHelper::get_exception(try_catch_run));
            return ERR_COMPILATION_FAILED;
        }
        return OK;
    }

    NativeClassInfoPtr Environment::expose_class(const StringName& p_type_name, NativeClassID* r_class_id)
    {
        DeferredClassRegister* class_register = class_register_map_.getptr(p_type_name);
        if (jsb_unlikely(!class_register))
        {
            // Some engine classes are registered after Environment creation.
            // Resolve their advertised alias against the current ClassDB on
            // the first miss, then retain the normal reverse-name mapping.
            internal::StringNames& names = internal::StringNames::get_singleton();
            if (internal::Settings::get_camel_case_bindings_enabled()
                && !ClassDB::classes.has(names.get_original_name(p_type_name)))
            {
#if GODOT_4_6_OR_NEWER
                LocalVector<StringName> registered_class_list;
                ClassDB::get_class_list(registered_class_list);
#else
                List<StringName> registered_class_list;
                ClassDB::get_class_list(&registered_class_list);
#endif
                for (const StringName& original_name : registered_class_list)
                {
                    if (internal::NamingUtil::get_class_name(original_name) == p_type_name)
                    {
                        names.add_replacement(original_name, p_type_name);
                        return expose_godot_object_class(ClassDB::classes.getptr(original_name), r_class_id);
                    }
                }
            }
            if (r_class_id) *r_class_id = {};
            return nullptr;
        }

        // return cache
        if (class_register->id)
        {
            if (r_class_id) *r_class_id = class_register->id;
            NativeClassInfoPtr class_info = this->get_native_class(class_register->id);
            jsb_check(class_info->name == p_type_name);
            return class_info;
        }

        // bind and cache the class immediately
        {
            const v8::Local<v8::Function> class_ = class_register->register_func(ClassRegister {
                this,
                p_type_name,
                this->isolate_,
                this->context_.Get(this->isolate_),
            }, &class_register->id)->clazz.Get(this->isolate_);
            jsb_check(class_register->id);
            JSB_LOG(VeryVerbose, "register class %s (%d)", (String) p_type_name, class_register->id);
            if (r_class_id) *r_class_id = class_register->id;

            on_class_post_bind(p_type_name, class_);
            return get_native_class(class_register->id);
        }
    }

    NativeClassInfoPtr Environment::expose_godot_object_class(const ClassDB::ClassInfo* p_class_info, NativeClassID* r_class_id)
    {
        if (!p_class_info)
        {
            if (r_class_id) *r_class_id = {};
            return nullptr;
        }

        String class_name = internal::NamingUtil::get_class_name(reflected_name(p_class_info));

        if (const NativeClassID* it = godot_classes_index_.getptr(class_name))
        {
            if (r_class_id) *r_class_id = *it;
            NativeClassInfoPtr class_info = native_classes_.get_value_scoped(*it);
            JSB_LOG(VeryVerbose, "return cached native class %s (%d) addr:%s", class_info->name, *it, class_info.ptr());
            jsb_check(internal::NamingUtil::get_class_name(class_info->name) == class_name);
            jsb_check(!class_info->clazz.IsEmpty());
            return class_info;
        }

        NativeClassID class_id;
        const v8::Local<v8::Function> class_ = ObjectReflectBindingUtil::reflect_bind(this, p_class_info, &class_id)->clazz.Get(isolate_);
        jsb_check(class_id);
        if (r_class_id) *r_class_id = class_id;
        on_class_post_bind(class_name, class_);

        return this->get_native_class(class_id);
    }

    void Environment::on_class_post_bind(const StringName& p_class_name, const v8::Local<v8::Function>& p_class)
    {
        if (_execution_deferred)
        {
            deferred_class_post_binds_.push_back({ p_class_name, p_class });
            return;
        }

        _execute_class_post_bind(p_class_name, p_class);
    }

    JSValueMove Environment::eval_source(const char* p_source, int p_length, const String& p_filename, Error& r_err)
    {
        JSB_BENCHMARK_SCOPE(JSRealm, eval_source);
        v8::Isolate::Scope isolate_scope(isolate_);
        v8::HandleScope handle_scope(isolate_);
        const v8::Local<v8::Context> context = context_.Get(isolate_);
        v8::Context::Scope context_scope(context);

        const impl::TryCatch try_catch_run(isolate_);
        const v8::MaybeLocal<v8::Value> maybe = impl::Helper::eval(context, p_source, p_length, p_filename);
        if (try_catch_run.has_caught())
        {
            r_err = ERR_COMPILATION_FAILED;
            JSB_LOG(Error, "failed to eval_source: %s", BridgeHelper::get_exception(try_catch_run));
            return JSValueMove();
        }

        r_err = OK;
        v8::Local<v8::Value> rval;
        if (!maybe.ToLocal(&rval))
        {
            return JSValueMove();
        }
        return JSValueMove(shared_from_this(), rval);
    }

    bool Environment::_get_main_module(v8::Local<v8::Object>* r_main_module) const
    {
        if (const JavaScriptModule* cmain_module = module_cache_.get_main())
        {
            if (r_main_module)
            {
                *r_main_module = cmain_module->module.Get(get_isolate());
            }
            return true;
        }
        return false;
    }

    bool Environment::validate_script(const String &p_path)
    {
        //TODO try to compile?
        return true;
    }

    bool Environment::release_function(ObjectCacheID p_func_id)
    {
        this->check_internal_state();
        if (function_bank_.is_valid_index(p_func_id))
        {
            TStrongRef<v8::Function>& strong_ref = function_bank_.get_value(p_func_id);
            if (strong_ref.unref())
            {
                v8::Isolate* isolate = get_isolate();
                v8::Isolate::Scope isolate_scope(isolate);
                v8::HandleScope handle_scope(isolate);
                if (jsb_likely(!strong_ref.object_.IsEmpty()))
                {
                    const size_t r = function_refs_.erase(TWeakRef(isolate, strong_ref.object_));
                    jsb_unused(r);
                    jsb_check(r != 0);
                }
                else
                {
                    JSB_LOG(Verbose, "(not an error if Environment is disposing) try to release a function which has already been disposed %s", p_func_id);
                }
                function_bank_.remove_at_checked(p_func_id);
            }
            return true;
        }
        return false;
    }

    Variant Environment::_call(v8::Isolate* isolate, const v8::Local<v8::Context>& context, const v8::Local<v8::Function>& p_func, const v8::Local<v8::Value>& p_self, const Variant** p_args, int p_argcount, Callable::CallError& r_error, [[maybe_unused]] bool p_script_method)
    {
        if (Environment::wrap(isolate)->native_cleanup_phase() != 0) { r_error.error = Callable::CallError::CALL_OK; return {}; }
        using LocalValue = v8::Local<v8::Value>;
        LocalValue* argv = jsb_stackalloc(LocalValue, p_argcount);
        for (int index = 0; index < p_argcount; ++index)
        {
            memnew_placement(&argv[index], LocalValue);
            if (!TypeConvert::gd_var_to_js(isolate, context, *p_args[index], argv[index]))
            {
                // revert constructed values if error occurred
                while (index >= 0) argv[index--].~LocalValue();
                r_error.error = Callable::CallError::CALL_ERROR_INVALID_METHOD;
                return {};
            }
        }

        const impl::TryCatch try_catch_run(isolate);
        v8::MaybeLocal<v8::Value> rval = p_func->Call(context, p_self, p_argcount, argv);

        for (int index = 0; index < p_argcount; ++index)
        {
            argv[index].~LocalValue();
        }
        if (try_catch_run.has_caught())
        {
            String exception;
#if JSB_WITH_WEB
            if (p_script_method)
            {
                String message;
                String stack;
                internal::SourcePosition position;
                try_catch_run.get_message(&message, &stack);
                stack = Environment::wrap(isolate)->get_source_map_cache().process_source_position(stack, &position);
                exception = message.is_empty() ? stack : (stack.is_empty() ? message : message + "\n" + stack);
                const CharString encoded_message = (message.is_empty() ? String("Script callback threw") : message.substr(0, 1024)).utf8();
                const CharString encoded_stack = stack.substr(0, 4096).utf8();
                const CharString encoded_path = position.filename.begins_with("res://") && position.filename.length() < 256
                        ? position.filename.utf8() : CharString();
                jsbi_report_script_error(encoded_message.get_data(), encoded_stack.get_data(), encoded_path.get_data(), position.line, position.column);
            }
            else
#endif
            {
                exception = BridgeHelper::get_exception(try_catch_run);
            }
            JSB_LOG(Error, "exception thrown in function:\n%s", exception);
            r_error.error = Callable::CallError::CALL_ERROR_INVALID_METHOD;
            return {};
        }

        v8::Local<v8::Value> rval_checked;
        if (!rval.ToLocal(&rval_checked))
        {
            return {};
        }

        Variant rvar;
        if (!TypeConvert::js_to_gd_var(isolate, context, rval_checked, rvar))
        {
            //TODO if a function returns a Promise for godot script callbacks (such as _ready), it's safe to return as nothing without error?
            if (!rval_checked->IsPromise())
            {
                JSB_LOG(Error, "failed to translate returned value");
                r_error.error = Callable::CallError::CALL_ERROR_INVALID_METHOD;
            }
            return {};
        }
        return rvar;
    }

    bool Environment::get_script_property_value(NativeObjectID p_object_id, const ScriptPropertyInfo& p_info, Variant& r_val)
    {
        if (native_cleanup_phase() != 0) return false;
        this->check_internal_state();
        if (!this->object_db_.has_object(p_object_id))
        {
            return false;
        }

        v8::Isolate* isolate = get_isolate();
        v8::Isolate::Scope isolate_scope(isolate);
        v8::HandleScope handle_scope(isolate);
        const v8::Local<v8::Context> context = this->get_context();
        v8::Context::Scope context_scope(context);
        const v8::Local<v8::Object> self = this->get_object(p_object_id);
        const v8::Local<v8::String> name = this->get_string_value(p_info.name);
        v8::Local<v8::Value> value;

        impl::TryCatch try_catch(isolate);
        bool get_result = self->Get(context, name).ToLocal(&value);

        if (try_catch.has_caught())
        {
            JSB_LOG(Error, "Failed to get property '%s' on a %s: %s", p_info.name, p_info.class_name, jsb::BridgeHelper::get_exception(try_catch));
            return false;
        }

        if (!get_result)
        {
            return false;
        }

        if (!TypeConvert::js_to_gd_var(isolate, context, value, p_info.type, r_val))
        {
            JSB_LOG(Error, "Failed to get property '%s' on a %s: Failed to convert result to a Godot type", p_info.name, p_info.class_name);
            return false;
        }
        return true;
    }

    bool Environment::set_script_property_value(NativeObjectID p_object_id, const ScriptPropertyInfo& p_info, const Variant& p_val)
    {
        if (native_cleanup_phase() != 0) return false;
        this->check_internal_state();
        if (!this->object_db_.has_object(p_object_id))
        {
            return false;
        }

        v8::Isolate* isolate = get_isolate();
        v8::Isolate::Scope isolate_scope(isolate);
        v8::HandleScope handle_scope(isolate);
        const v8::Local<v8::Context> context = this->get_context();
        v8::Context::Scope context_scope(context);
        const v8::Local<v8::Object> self = this->get_object(p_object_id);
        const v8::Local<v8::String> name = this->get_string_value(p_info.name);
        v8::Local<v8::Value> value;
        if (!TypeConvert::gd_var_to_js(isolate, context, p_val, p_info.type, value))
        {
            return false;
        }

        impl::TryCatch try_catch(isolate);
        v8::Maybe<bool> set_result = self->Set(context, name, value);

        if (try_catch.has_caught())
        {
            JSB_LOG(Error, "Failed to set property '%s' on a %s: %s", p_info.name, p_info.class_name, jsb::BridgeHelper::get_exception(try_catch));
            return false;
        }

        return set_result.IsJust();
    }

    bool Environment::get_default_property_value(ScriptClassInfo& p_class_info, const StringName& p_name, Variant& r_val)
    {
        evaluate_default_values(p_class_info);
        if (const ScriptPropertyInfo* script_prop = p_class_info.properties.getptr(p_name))
        {
            r_val = script_prop->default_value;
            return true;
        }

        return false;
    }

    void Environment::evaluate_default_values(ScriptClassInfo& p_class_info)
    {
        if (p_class_info.flags & ScriptClassFlags::_Evaluated)
        {
            return;
        }

        check_internal_state();
        p_class_info.flags = (ScriptClassFlags::Type) (p_class_info.flags | ScriptClassFlags::_Evaluated);

        v8::Isolate* isolate = get_isolate();
        v8::Isolate::Scope isolate_scope(isolate);
        v8::HandleScope handle_scope(isolate);
        const v8::Local<v8::Context> context = get_context();
        v8::Context::Scope context_scope(context);

        {
            const v8::Local<v8::Object> class_obj = p_class_info.js_class.Get(isolate);
            const impl::TryCatch try_catch_run(isolate);
            const v8::MaybeLocal<v8::Value> constructed_value = class_obj->CallAsConstructor(context, 0, nullptr);

            if (try_catch_run.has_caught())
            {
                JSB_LOG(Error, "something wrong when constructing '%s'\n%s",
                    p_class_info.js_class_name,
                    BridgeHelper::get_exception(try_catch_run));
                return;
            }

            v8::Local<v8::Value> instance;
            if (!constructed_value.ToLocal(&instance) || !instance->IsObject())
            {
                JSB_LOG(Error, "bad instance '%s", p_class_info.js_class_name);
                return;
            }

            const v8::Local<v8::Object> class_default_object = instance.As<v8::Object>();

            // read from the class default object
            for (auto& prop_kv : p_class_info.properties)
            {
                v8::Local<v8::Value> value;
                const ScriptPropertyInfo& prop_info = prop_kv.value;

                // try read default value from CDO.
                // pretend nothing's wrong if failed by constructing a default value in-place
                if (!class_default_object->Get(context, get_string_value(prop_kv.key)).ToLocal(&value)
                    || !TypeConvert::js_to_gd_var(isolate, context, value, prop_info.type, prop_kv.value.default_value))
                {
                    JSB_LOG(Warning, "failed to get/translate default value of '%s' from CDO", prop_kv.key);
                    ::jsb::internal::VariantUtil::construct_variant(prop_kv.value.default_value, prop_info.type);
                }
            }

            Object* pointer = (Object*) get_verified_object(class_default_object, NativeClassType::GodotObject);

            if (!pointer)
            {
                JSB_LOG(Error, "failed to obtain reference to instantiated '%s' default object", p_class_info.js_class_name);
                return;
            }

            memdelete(pointer);
        }
    }

    void Environment::call_script_prelude(ScriptClassID p_script_class_id, NativeObjectID p_object_id)
    {
        this->check_internal_state();
        jsb_check(p_object_id);
        jsb_checkf(ClassDB::is_parent_class(this->get_script_class(p_script_class_id)->native_class_name, jsb_string_name(Node)), "only Node has a prelude call");

        v8::Isolate* isolate = get_isolate();
        v8::Isolate::Scope isolate_scope(isolate);
        v8::HandleScope handle_scope(isolate);
        const v8::Local<v8::Context> context = this->get_context();
        v8::Context::Scope context_scope(context);
        const v8::Local<v8::Object> self = this->get_object(p_object_id);

        Variant unpacked;
        if (!TypeConvert::js_to_gd_var(isolate, context, self, Variant::OBJECT, unpacked) || unpacked.is_null())
        {
            JSB_LOG(Error, "failed to access 'this'");
            return;
        }

        // handle all @onready properties
        v8::Local<v8::Value> val_test;
        if (self->Get(context, jsb_symbol(this, ClassImplicitReadyFuncs)).ToLocal(&val_test) && val_test->IsArray())
        {
            const v8::Local<v8::Array> collection = val_test.As<v8::Array>();
            const uint32_t len = collection->Length();
            const Node* node = (Node*)(Object*) unpacked;

            for (uint32_t index = 0; index < len; ++index)
            {
                const v8::Local<v8::Object> element = collection->Get(context, index).ToLocalChecked().As<v8::Object>();
                const v8::Local<v8::String> element_name = element->Get(context, jsb_name(this, name)).ToLocalChecked().As<v8::String>();
                v8::Local<v8::Value> element_value = element->Get(context, jsb_name(this, evaluator)).ToLocalChecked();

                if (element_value->IsString())
                {
                    const String node_path_str = impl::Helper::to_string(isolate, element_value);
                    Node* child_node = node->get_node(node_path_str);
                    if (!child_node)
                    {
                        self->Set(context, element_name, v8::Null(isolate)).Check();
                        return;
                    }
                    v8::Local<v8::Object> child_object;
                    if (!TypeConvert::gd_obj_to_js(isolate, context, child_node, child_object))
                    {
                        JSB_LOG(Error, "failed to evaluate onready value for %s", node_path_str);
                        return;
                    }
                    self->Set(context, element_name, child_object).Check();
                }
                else if (element_value->IsFunction())
                {
                    v8::Local<v8::Value> argv[] = { self };
                    const impl::TryCatch try_catch_run(isolate);
                    v8::MaybeLocal<v8::Value> result = element_value.As<v8::Function>()->Call(context, self, std::size(argv), argv);
                    if (try_catch_run.has_caught())
                    {
                        JSB_LOG(Warning, "something wrong when evaluating onready '%s'\n%s",
                            impl::Helper::to_string(isolate, element_name),
                            BridgeHelper::get_exception(try_catch_run));
                        return;
                    }

                    v8::Maybe<bool> assignment = result.IsEmpty()
                        ? self->Set(context, element_name, v8::Local<v8::Value>(v8::Undefined(isolate)))
                        : self->Set(context, element_name, result.ToLocalChecked());
                    if (try_catch_run.has_caught())
                    {
                        JSB_LOG(Warning, "something wrong assigning onready result to '%s'\n%s",
                            impl::Helper::to_string(isolate, element_name),
                            BridgeHelper::get_exception(try_catch_run));
                        return;
                    }
                    if (assignment.IsNothing())
                    {
                        JSB_LOG(Warning, "failed to assign onready result to '%s'\n%s",
                            impl::Helper::to_string(isolate, element_name));
                        return;
                    }
                }
            }
        }
    }

    Variant Environment::call_script_method(ScriptClassID p_script_class_id, NativeObjectID p_object_id, const StringName& p_method, const Variant** p_argv, int p_argc, Callable::CallError& r_error)
    {
        if (native_cleanup_phase() != 0) { r_error.error = Callable::CallError::CALL_OK; return {}; }
        // static calls are not supported
        if (!p_object_id)
        {
            return {};
        }

        if (!is_caller_thread())
        {
            const uint64_t caller_thread_id = Thread::get_caller_id();
            String object_type = "<unresolved>";
            String node_path = "<not-node-or-not-in-tree>";
            String owner_instance_id = "0";
            String script_instance_ptr = "0";
            String script_env_thread = "0";

            if (object_db_.has_object(p_object_id))
            {
                Object* object = jsb::compat::ObjectDB::get_instance(ObjectID(*p_object_id));

                if (object)
                {
                    owner_instance_id = String::num_uint64(object->get_instance_id());
                    object_type = object->get_class();

                    if (ScriptInstance* script_instance = object->get_script_instance())
                    {
                        script_instance_ptr = String::num_uint64((uintptr_t) script_instance);

                        if (const GodotJSScriptInstance* godot_js_instance = dynamic_cast<const GodotJSScriptInstance*>(script_instance))
                        {
                            script_env_thread = String::num_uint64(godot_js_instance->get_env_thread_id());
                        }
                    }

                    if (const Node* node = Object::cast_to<Node>(object))
                    {
                        if (node->is_inside_tree())
                        {
                            node_path = String(node->get_path());
                        }
                    }
                }
            }

            JSB_LOG(Error, "can not call script method from a different thread (env_thread=%s caller_thread=%s node_safe=%d group_processing=%d object_id=%s object_instance_id=%s script_instance_ptr=%s script_env_thread=%s method=%s object_type=%s node_path=%s)",
                String::num_uint64((uint64_t) thread_id_),
                String::num_uint64((uint64_t) caller_thread_id),
                (int) is_current_thread_safe_for_nodes(),
                (int) Node::is_group_processing(),
                String::num_uint64(*p_object_id),
                owner_instance_id,
                script_instance_ptr,
                script_env_thread,
                String(p_method),
                object_type,
                node_path);

            r_error.error = Callable::CallError::CALL_ERROR_INVALID_METHOD;
            return {};
        }

        v8::Isolate* isolate = get_isolate();
        v8::Isolate::Scope isolate_scope(isolate);
        v8::HandleScope handle_scope(isolate);
        const v8::Local<v8::Context> context = this->get_context();
        v8::Context::Scope context_scope(context);

        ScriptClassInfoPtr script_class_info = script_classes_.get_value_scoped(p_script_class_id);
        bool react_owned = false;
        {
            const ObjectHandleConstPtr handle = object_db_.try_get_object(p_object_id);
            react_owned = handle && handle->react_owner_token != 0;
        }
        if (react_owned && p_method != SceneStringNames::get_singleton()->_ready)
        {
            String exposed_name = p_method;
            if (exposed_name.begins_with("_")) exposed_name = internal::NamingUtil::get_member_name(exposed_name);
            if (!script_class_info->methods.has(exposed_name))
            {
                // Owned hosts use generated leaf/launcher Scripts. A native
                // inherited proxy is not a Script override: let Object::callp
                // fall through to ClassDB for engine callbacks such as
                // CanvasItem::_top_level_raise_self. Ordinary JSB callers still
                // pass the ownership guard before reaching this dispatch path.
                r_error.error = Callable::CallError::CALL_ERROR_INVALID_METHOD;
                return {};
            }
        }
        const internal::TypeGen<StringName, v8::Global<v8::Function>>::UnorderedMapIt it = script_class_info->method_cache.find(p_method);
        v8::Local<v8::Function> method_func;
        if (it == script_class_info->method_cache.end())
        {
            const v8::Local<v8::Object> class_obj = script_class_info->js_class.Get(isolate);
            const v8::Local<v8::Value> prototype = class_obj->Get(context, jsb_name(this, prototype)).ToLocalChecked();
            jsb_check(prototype->IsObject());
            v8::Local<v8::Value> method;
            String exposed_name = p_method;

            if (exposed_name.begins_with("_"))
            {
                exposed_name = internal::NamingUtil::get_member_name(exposed_name);
            }

            if (prototype.As<v8::Object>()->Get(context, this->get_string_value(exposed_name)).ToLocal(&method) && method->IsFunction())
            {
                method_func = method.As<v8::Function>();
                script_class_info->method_cache[p_method] = v8::Global<v8::Function>(isolate_, method_func);
            }
            else
            {
                script_class_info->method_cache[p_method] = v8::Global<v8::Function>();
                JSB_LOG(Verbose, "method not found %s.%s (%s)", script_class_info->js_class_name, exposed_name, script_class_info->module_id);
            }
        }
        else
        {
            if (!it->second.IsEmpty()) method_func = it->second.Get(isolate);
        }
        script_class_info = nullptr;

        v8::Local<v8::Object> self;
        if (!this->try_get_object(p_object_id, self))
        {
            JSB_LOG(Error, "invalid `this` for calling function");
            r_error.error = Callable::CallError::CALL_ERROR_INVALID_METHOD;
            return {};
        }

        if (p_method == SceneStringNames::get_singleton()->_ready)
        {
            call_script_prelude(p_script_class_id, p_object_id);
        }

        if (method_func.IsEmpty())
        {
            r_error.error = Callable::CallError::CALL_ERROR_INVALID_METHOD;
            return {};
        }
        return _call(isolate, context, method_func, self, p_argv, p_argc, r_error, true);
    }

    Variant Environment::call_function(void* p_pointer, ObjectCacheID p_func_id, const Variant** p_args, int p_argcount, Callable::CallError& r_error)
    {
        if (native_cleanup_phase() != 0) { r_error.error = Callable::CallError::CALL_OK; return {}; }
        this->check_internal_state();
        if (!function_bank_.is_valid_index(p_func_id))
        {
            r_error.error = Callable::CallError::CALL_ERROR_INVALID_METHOD;
            return {};
        }

        v8::Isolate* isolate = get_isolate();
        v8::Isolate::Scope isolate_scope(isolate);
        v8::HandleScope handle_scope(isolate);
        const v8::Local<v8::Context> context = this->get_context();
        v8::Context::Scope context_scope(context);

        if (p_pointer)
        {
            v8::Local<v8::Object> self;

            // if object_id is nonzero but can't be found in `objects_` registry, it usually means that this invocation originally triggered by JS GC.
            // the JS Object is disposed before the Godot Object, but Godot will post notifications (like NOTIFICATION_PREDELETE) to script instances.
            if (!this->try_get_object(p_pointer, self))
            {
                JSB_LOG(Error, "invalid `this` for calling function");
                r_error.error = Callable::CallError::CALL_ERROR_INVALID_METHOD;
                return {};
            }
            const TStrongRef<v8::Function>& js_func = function_bank_.get_value(p_func_id);
            jsb_check(js_func);
            return _call(isolate, context, js_func.object_.Get(isolate), self, p_args, p_argcount, r_error);
        }

        // if pointer is nullptr, we just call the func with `this` as undefined (a dead object),
        // let JS throw an error if the function is actually not expected to be called without `this`
        const TStrongRef<v8::Function>& js_func = function_bank_.get_value(p_func_id);
        jsb_check(js_func);
        return _call(isolate, context, js_func.object_.Get(isolate), v8::Undefined(isolate), p_args, p_argcount, r_error);
    }

    bool Environment::prepare_transfer_out(NativeObjectID p_worker_handle_id, int transfer_index, const Variant& p_variant, TransferData& r_transfer_data)
    {
        if (native_cleanup_phase() != 0) { impl::Helper::throw_error(isolate_, "E_NATIVE_TRANSFER: native cleanup admission is closed"); return false; }
        Object* object = p_variant.get_type() == Variant::OBJECT ? p_variant.get_validated_object() : nullptr;
        if (p_variant.get_type() == Variant::OBJECT && !object)
        {
            impl::Helper::throw_error(isolate_, "E_NATIVE_TRANSFER: cannot transfer an invalid Object");
            return false;
        }
        if (object && (ReactBridge::protects_structure(object) || (native_world_ && native_world_->suppress_finalization(object->get_instance_id(), binding_epoch_))))
        {
            impl::Helper::throw_error(isolate_, "E_NATIVE_TRANSFER: a claimed/owned Node cannot leave its owner environment");
            return false;
        }
        r_transfer_data.source_worker_id = p_worker_handle_id;
        r_transfer_data.transfer_index = transfer_index;
        r_transfer_data.variant = p_variant;

        if (p_variant.get_type() == Variant::OBJECT)
        {
            Object* obj = object;
            jsb_check(obj && object_db_.has_object(obj) && jsb::compat::ObjectDB::get_instance(p_variant));

            if (ScriptInstance* script_instance = obj->get_script_instance())
            {
                jsb_check(script_instance);
                const Ref script = script_instance->get_script();
                jsb_check(script.is_valid());

                script_instance->get_property_state(r_transfer_data.state);
                r_transfer_data.script_path = script->get_path();
            }
        }
        return true;
    }

    bool Environment::validate_transfer_out(const TransferData& p_data, v8::Global<v8::Object>& p_pin)
    {
        if (!is_caller_thread()) return false;
        v8::Isolate::Scope isolate_scope(isolate_);
        if (native_cleanup_phase() != 0 || (flags_ & EF_PreDispose))
        {
            impl::Helper::throw_error(isolate_, "E_NATIVE_TRANSFER: source epoch is closed");
            return false;
        }
        if (p_data.variant.get_type() != Variant::OBJECT) return true;
        Object* object = p_data.variant.get_validated_object();
        if (!object || ReactBridge::protects_structure(object) ||
            (native_world_ && native_world_->suppress_finalization(object->get_instance_id(), binding_epoch_)))
        {
            impl::Helper::throw_error(isolate_, "E_NATIVE_TRANSFER: source Object is invalid or claimed by an owner");
            return false;
        }
        v8::HandleScope handle_scope(isolate_);
        v8::Local<v8::Object> wrapper;
        if (!try_get_object(object, wrapper) || !verify_object(object, wrapper))
        {
            impl::Helper::throw_error(isolate_, "E_NATIVE_TRANSFER: source binding changed during serialization");
            return false;
        }
        // Keep every source wrapper alive until the entire publication ends.
        // Resetting a binding during commit cannot collect its JS property graph.
        p_pin.Reset(isolate_, wrapper);
        return true;
    }

    bool Environment::finalize_transfer_out(const TransferData& p_transfer_data)
    {
        const Variant& variant = p_transfer_data.variant;

        if (variant.get_type() == Variant::OBJECT)
        {
            Object* obj = variant.get_validated_object();
            if (!obj)
            {
                impl::Helper::throw_error(isolate_, "E_NATIVE_TRANSFER: transferred Object is no longer valid");
                return false;
            }
            if (ReactBridge::protects_structure(obj) || (native_world_ && native_world_->suppress_finalization(obj->get_instance_id(), binding_epoch_)))
            {
                impl::Helper::throw_error(isolate_, "E_NATIVE_TRANSFER: a claimed/owned Node cannot be transferred");
                return false;
            }
            // A duplicate/stale finalize cannot release another binding's reference.
            if (!object_db_.has_object(obj)) return true;
            obj->set_script_instance(nullptr);
            free_object(obj, FinalizationType::None);
            // TransferData::variant is the RAII in-flight owner. Release the
            // removed source wrapper now, including when delivery is cancelled.
            if (obj->is_ref_counted())
            {
                const bool dead = static_cast<RefCounted*>(obj)->unreference();
                jsb_check(!dead); // the transport Variant still owns a reference
            }
        }

        // For now, we don't do anything special with variants since Godot's variant types are thread safe and use
        // copy-on-write semantics. Technically, it may be advantageous for us to (in future?) clear the variant in the
        // source environment since Godot has optimizations in place that will skip reallocation of the underlying data
        // upon mutation if there's a single reference to that data.
        return true;
    }

    void Environment::transfer_in_bind(const v8::Local<v8::Context>& p_context, const TransferData& p_data)
    {
        if (native_cleanup_phase() != 0) return;
        if (p_data.variant.get_type() != Variant::Type::OBJECT)
        {
            return;
        }

        const ObjectID object_id = p_data.variant;
        Object* instance = jsb::compat::ObjectDB::get_instance(object_id);

        if (!instance)
        {
            JSB_LOG(Error, "transferred object not found: %d", (uint64_t) object_id);
            return;
        }

        if (ReactBridge::protects_structure(instance) || (native_world_ && native_world_->suppress_finalization(instance->get_instance_id(), binding_epoch_)))
        {
            impl::Helper::throw_error(isolate_, "E_NATIVE_TRANSFER: another environment cannot bind a claimed/owned Node");
            return;
        }

        const bool has_script_path = !p_data.script_path.is_empty();

        if (has_script_path)
        {
            const Ref<GodotJSScript> script = ResourceLoader::load(p_data.script_path);

            if (script.is_valid())
            {
                // Always rebind transferred scripts onto the receiver environment.
                // Existing instances can be stale and still reference a source worker env.
                if (instance->get_script_instance())
                {
                    instance->set_script_instance(nullptr);
                }

                ScriptInstance* script_instance = script->instance_create(instance);

                if (!script_instance)
                {
                    JSB_LOG(Error, "failed to instantiate transferred script for object %d: %s", (uint64_t) object_id, p_data.script_path);
                }
            }
            else
            {
                JSB_LOG(Error, "failed to load transferred script for object %d: %s", (uint64_t) object_id, p_data.script_path);
            }
        }

        if (!object_db_.has_object(instance))
        {
            v8::Local<v8::Object> obj;
            jsb_check(TypeConvert::gd_obj_to_js(isolate_, p_context, instance, obj));
        }
    }

    void Environment::transfer_in_apply_state(const TransferData& p_data)
    {
        if (native_cleanup_phase() != 0) return;
        if (p_data.variant.get_type() != Variant::Type::OBJECT)
        {
            return;
        }

        const ObjectID object_id = p_data.variant;
        Object* instance = jsb::compat::ObjectDB::get_instance(object_id);

        if (!instance)
        {
            JSB_LOG(Error, "transferred object not found while applying state: %d", (uint64_t) object_id);
            return;
        }
        if (ReactBridge::protects_structure(instance) || (native_world_ && native_world_->suppress_finalization(instance->get_instance_id(), binding_epoch_)))
        {
            impl::Helper::throw_error(isolate_, "E_NATIVE_TRANSFER: another environment cannot apply state to a claimed/owned Node");
            return;
        }

        if (p_data.script_path.is_empty())
        {
            return;
        }

        ScriptInstance* script_instance = instance->get_script_instance();

        if (!script_instance)
        {
            const Ref<GodotJSScript> script = ResourceLoader::load(p_data.script_path);

            if (!script.is_valid())
            {
                JSB_LOG(Error, "failed to load transferred script for object %d: %s", (uint64_t) object_id, p_data.script_path);
                return;
            }

            script_instance = script->instance_create(instance);
        }
        if (!script_instance) return;

        for (const Pair<StringName, Variant>& pair : p_data.state)
        {
            script_instance->set(pair.first, pair.second);
        }
    }

    void Environment::transfer_to_host(Environment* p_from, Environment* p_to, NativeObjectID p_worker_handle_id, const Variant& p_variant)
    {
        if (p_variant.get_type() == Variant::OBJECT)
        {
            TransferData* transfer_data = memnew(TransferData);
            if (!p_from->prepare_transfer_out(p_worker_handle_id, 0, p_variant, *transfer_data))
            {
                memdelete(transfer_data);
                return;
            }
            v8::Global<v8::Object> pin;
            if (!p_from->validate_transfer_out(*transfer_data, pin) || !p_from->finalize_transfer_out(*transfer_data))
            { memdelete(transfer_data); return; }
            p_to->add_async_call(AsyncCall::TYPE_TRANSFER_, transfer_data);
        }
        else
        {
            p_to->add_async_call(AsyncCall::TYPE_TRANSFER_, memnew(TransferData(p_worker_handle_id, 0, p_variant)));
        }
    }

    void Environment::_on_gc_request()
    {
        string_name_cache_.shrink();
        source_map_cache_.clear();

        // `dispose()` explicitly destroys bound objects, and shutdown-time forced GC has caused
        // fatal crashes while V8 is invoking weak callbacks. Skip forced collection in this state.
        if (flags_ & EF_PreDispose)
        {
            return;
        }

#if JSB_EXPOSE_GC_FOR_TESTING
        isolate_->RequestGarbageCollectionForTesting(v8::Isolate::kFullGarbageCollection);
#else
        isolate_->LowMemoryNotification();
#endif
    }

    void Environment::gc()
    {
        const auto list = EnvironmentStore::get_shared().get_list();
        for (auto& it : list)
        {
            // skip environments that are about to be disposed or already disposed
            if (it->flags_ & EF_PreDispose) continue;

            it->add_async_call(AsyncCall::TYPE_GC_REQUEST, nullptr);
        }
    }

    AsyncModuleManager& Environment::get_async_module_manager()
    {
        check_internal_state();
        if (!async_module_manager_)
        {
            async_module_manager_ = memnew(AsyncModuleManager);
        }
        return *async_module_manager_;
    }

}
