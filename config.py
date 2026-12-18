# config.py
import os

def can_build(env, platform):
    # 4.8 moved RegEx into core and split TileMapLayer into its own module.
    module_name = getattr(env, "current_module", os.path.basename(os.path.dirname(__file__)))
    if os.path.isfile("core/string/regex.h"):
        env.module_add_dependencies(module_name, ["tilemap"])
    else:
        env.module_add_dependencies(module_name, ["regex"])
    return True

def get_opts(platform):
    from SCons.Variables import BoolVariable, EnumVariable

    return [
        BoolVariable("skip_js_runtime", "Skip building GodotJS JavaScript runtime files", False),
        BoolVariable("enable_legacy_react", "Build the deprecated React native ownership pipeline (compatibility tests only)", False),
        BoolVariable("use_typescript", "Build with typescript support (enabled by default)", True),
        BoolVariable("use_jsc", "Prefer to use JavaScriptCore (only for macos and ios)", False),
        BoolVariable("use_quickjs", "Prefer to use QuickJS rather than the default VM on the current platform", False),
        BoolVariable("use_quickjs_ng", "Prefer to use QuickJS-NG rather than the default VM on the current platform", False),
    ]

def configure(env):
    pass

def get_icons_path():
    return "weaver-editor/icons"

