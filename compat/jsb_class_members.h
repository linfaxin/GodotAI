#pragma once

#include "jsb_engine_version_comparison.h"
#include "core/object/class_db.h"

#if GODOT_4_8_OR_NEWER
#include "core/object/gdtype.h"
#endif

namespace jsb
{
#if GODOT_4_8_OR_NEWER
    // Only reflect members declared here. The JS prototype supplies inherited members.
    struct PropertyBinding
    {
        Variant::Type type;
        int index;
        StringName getter, setter;
        MethodBind *_getptr, *_setptr;
    };

    struct EnumBinding
    {
        List<StringName> constants;
        bool is_bitfield = false;
    };

    struct ClassMembers
    {
        StringName name, inherits;
        HashMap<StringName, PropertyBinding> property_setget;
        HashMap<StringName, PropertyInfo> property_map;
        HashMap<StringName, MethodBind*> method_map;
        HashMap<StringName, MethodInfo> signal_map;
        HashMap<StringName, EnumBinding> enum_map;
        AHashMap<StringName, int64_t> constant_map;

        explicit ClassMembers(const ClassDB::ClassInfo& info)
        {
            using Type = GDType::Member::Type;
            const GDType& type = *info.gdtype;
            name = type.get_name();
            inherits = type.get_super_type_name();
            for (const auto& entry : type.members(true))
            {
                const auto& data = entry.value.payload;
                switch (entry.value.type)
                {
                    case Type::PROPERTY:
                    {
                        const auto& p = data.property;
                        property_map.insert(entry.key, *p.property_info);
                        property_setget.insert(entry.key, PropertyBinding{
                            p.property_info->type, p.index,
                            p.getter ? p.getter->get_name() : StringName(),
                            p.setter ? p.setter->get_name() : StringName(),
                            const_cast<MethodBind*>(p.getter), const_cast<MethodBind*>(p.setter)});
                        break;
                    }
                    case Type::METHOD:
                        method_map.insert(entry.key, const_cast<MethodBind*>(data.method));
                        break;
                    case Type::SIGNAL:
                        signal_map.insert(entry.key, *data.signal);
                        break;
                    case Type::INTEGER_CONSTANT:
                        constant_map.insert(entry.key, data.integer_constant.value);
                        break;
                    case Type::ENUM:
                    {
                        enum_map[entry.key].is_bitfield = data.enum_info->is_bitfield;
                        auto& names = enum_map[entry.key].constants;
                        for (const auto& item : data.enum_info->values) names.push_back(item.key);
                        break;
                    }
                }
            }
        }
    };

    inline ClassMembers reflect_members(const ClassDB::ClassInfo& info) { return ClassMembers(info); }
    inline const StringName& reflected_name(const ClassDB::ClassInfo* info) { return info->gdtype->get_name(); }
#else
    using PropertyBinding = ClassDB::PropertySetGet;
    using EnumBinding = ClassDB::ClassInfo::EnumInfo;
    using ClassMembers = ClassDB::ClassInfo;
    inline const ClassMembers& reflect_members(const ClassDB::ClassInfo& info) { return info; }
    inline const StringName& reflected_name(const ClassDB::ClassInfo* info) { return info->name; }
#endif
}
