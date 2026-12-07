const guard = (code, release) => '#if defined(WEB_ENABLED) && ' + (release ? '' : 'defined(DEBUG_ENABLED) && ')
  + '!defined(THREADS_ENABLED)\n' + code + '\n#endif';

const advance = '\tMainFrameTime advance = main_timer_sync.advance(physics_step, physics_ticks_per_second);';
const clamp = '\tif (fixed_fps == -1 && advance.physics_steps > max_physics_steps) {';
const settled = '\n\t}\n\n\tif (Input::get_singleton()->is_agile_input_event_flushing()) {\n\t\tInput::get_singleton()->flush_buffered_events();\n\t}\n\n\tuint64_t process_begin';
const edits = release => [
  [advance, advance + '\n' + guard(`	// Playtest drivers opt in from the project. Ordinary runs retain the stock clock.
	SceneTree *const playtest_tree = SceneTree::get_singleton();
	Node *const playtest_driver = playtest_tree ? playtest_tree->get_first_node_in_group(SNAME("__godotai_playtest_v1")) : nullptr;
	const ObjectID playtest_id = playtest_driver ? playtest_driver->get_instance_id() : ObjectID();
	const int playtest_budget = playtest_driver && !playtest_tree->is_paused() ?
			CLAMP(int(playtest_driver->call(SNAME("_godotai_playtest_budget"))), 0, 24) : 0;
	const uint64_t playtest_deadline = OS::get_singleton()->get_ticks_usec() + 5000;
	if (playtest_budget > 0) {
		advance.physics_steps = playtest_budget;
		advance.process_step = physics_step;
		advance.interpolation_fraction = 0.0;
	}`, release)],
  [clamp, '\tif (\n' + guard('\t\t\tplaytest_budget == 0 &&', release) + '\n\t\t\tfixed_fps == -1 && advance.physics_steps > max_physics_steps) {'],
  [settled, '\n' + guard(`		if (Object *driver = ObjectDB::get_instance(playtest_id)) {
			driver->call(SNAME("_godotai_playtest_settled"));
			if (playtest_budget > 0 && (playtest_tree->is_paused() || OS::get_singleton()->get_ticks_usec() >= playtest_deadline)) {
				break;
			}
		} else if (playtest_budget > 0) {
			break;
		}`, release) + settled],
];

export const PLAYTEST_PATCH = 'godotjs-web-playtest-v1';
export const PLAYTEST_RELEASE_PATCH = 'godotjs-web-playtest-release-v1';
export function patchPlaytest(source, release = false) {
  for (const [before, after] of edits(release)) {
    if (source.includes(after)) continue;
    if (source.split(before).length !== 2) throw Error('E_PLAYTEST_NATIVE_PATCH: ' + before);
    source = source.replace(before, after);
  }
  return source;
}
export function unpatchPlaytest(source) {
  for (const release of [true, false]) {
    for (const [before, after] of edits(release).reverse()) source = source.replace(after, before);
  }
  return source;
}
