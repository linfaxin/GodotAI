#pragma once

#include <v8.h>

namespace jsb::impl {
    inline v8::Local<v8::Private> reflect_set_key(v8::Isolate* isolate) {
        return v8::Private::ForApi(isolate, v8::String::NewFromUtf8Literal(isolate, "godotjs.runtimeReflectSet"));
    }

    // Capture the realm's intrinsic before project code can replace Reflect.set.
    inline void install_reflect_set(v8::Local<v8::Context> context) {
        auto* isolate = context->GetIsolate();
        const auto global = context->Global();
        const auto reflect = global->Get(context, v8::String::NewFromUtf8Literal(isolate, "Reflect")).ToLocalChecked().As<v8::Object>();
        const auto setter = reflect->Get(context, v8::String::NewFromUtf8Literal(isolate, "set")).ToLocalChecked();
        global->SetPrivate(context, reflect_set_key(isolate), setter).Check();
    }

    // Object::Set can report success when a getter-only or non-writable property
    // rejects a write. Reflect.set returns the actual [[Set]] result without a readback.
    inline bool set_runtime_property(v8::Local<v8::Context> context, v8::Local<v8::Object> self,
                                     v8::Local<v8::Value> key, v8::Local<v8::Value> value) {
        auto* isolate = context->GetIsolate();
        v8::Local<v8::Value> setter;
        if (!context->Global()->GetPrivate(context, reflect_set_key(isolate)).ToLocal(&setter) || !setter->IsFunction()) return false;
        v8::Local<v8::Value> args[] = {self, key, value};
        v8::Local<v8::Value> result;
        return setter.As<v8::Function>()->Call(context, v8::Undefined(isolate), 3, args).ToLocal(&result) && result->IsTrue();
    }
}
