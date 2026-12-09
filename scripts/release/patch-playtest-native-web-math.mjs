/** Use the pinned Web rotation kernels in a native single-precision build. */
export const PLAYTEST_NATIVE_WEB_MATH_PATCH = 'godotjs-playtest-native-web-math-v1';

const files = {
  'core/math/transform_2d.cpp': { extension: 'inc', calls: { atan2: 1, cos: 4, sin: 4 } },
  'core/math/vector2.cpp': { extension: 'h', calls: { atan2: 2, cos: 2, sin: 2 } },
};
const include = '#include "core/string/ustring.h"';
const prefix = 'godotjs::playtest_web_trig::';
export const PLAYTEST_NATIVE_WEB_MATH_PATHS = Object.keys(files);
export const PLAYTEST_NATIVE_WEB_MATH_INPUTS = ['impl/shared/playtest-web-trig.h', 'impl/shared/playtest-web-trig.inc'];

export function patchPlaytestNativeWebMath(path, source, enabled) {
  const { extension, calls } = files[path];
  const patchedInclude = include + `\n#include "modules/GodotJS/impl/shared/playtest-web-trig.${extension}"\n\nstatic_assert(sizeof(real_t) == sizeof(float), "Web playtest math requires a single-precision engine");`;
  const patched = source.includes(patchedInclude);
  if ((!patched && (source.includes('playtest-web-trig.') || source.includes(prefix)))
    || source.split(patched ? patchedInclude : include).length !== 2) throw Error('Unsupported native playtest math layout: ' + path);
  let result = source;
  for (const [name, count] of Object.entries(calls)) {
    const standard = 'Math::' + name + '(';
    const portable = prefix + name + '(';
    const [before, other] = patched ? [portable, standard] : [standard, portable];
    if (source.split(before).length !== count + 1 || source.includes(other)) throw Error('Unexpected native playtest math calls: ' + path);
    if (enabled !== patched) result = result.replaceAll(before, other);
  }
  return enabled === patched ? source : result.replace(patched ? patchedInclude : include, enabled ? patchedInclude : include);
}
