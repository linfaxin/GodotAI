import {parseProject, type EditorProject} from './project-model.ts';

export const LIVE_SCRIPT_DIAGNOSTICS_DEMO_ID = 'live-script-diagnostics';
export const LIVE_SCRIPT_DIAGNOSTICS_ERROR = 'Example gameplay callback failed';
export const LIVE_SCRIPT_DIAGNOSTICS_SOURCE = '/src/LiveDiagnostics.ts';

export function createLiveScriptDiagnosticsDemo(profile: string, broken = true): EditorProject {
  return parseProject({
    schemaVersion: 4, runtime: 'engine', engineProfile: profile,
    launch: {kind: 'scene', source: 'project'},
    files: {
      '/project.godot': 'config_version=5\n[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      '/main.tscn': `[gd_scene load_steps=2 format=3]
[ext_resource type="Script" path="res://src/LiveDiagnostics.ts" id="1"]
[node name="LiveDiagnostics" type="Node2D"]
script = ExtResource("1")
position = Vector2(40, 120)
[node name="Marker" type="Polygon2D" parent="."]
polygon = PackedVector2Array(-10, -10, 10, -10, 10, 10, -10, 10)
color = Color(0.2, 0.8, 0.9, 1)
`,
      [LIVE_SCRIPT_DIAGNOSTICS_SOURCE]: `import {Node2D, Vector2} from 'godot';
const breakCallback = ${broken};

export default class LiveDiagnostics extends Node2D {
  private frames = 0;

  _process(delta: number) {
    this.frames++;
    if (this.frames === 15) {
      console.error('${LIVE_SCRIPT_DIAGNOSTICS_ERROR}');
      if (breakCallback) throw new Error('${LIVE_SCRIPT_DIAGNOSTICS_ERROR}');
    }
    const x = this.position.x + delta * 30;
    this.position = new Vector2(x > 240 ? 40 : x, 120);
  }
}
`,
    },
    editor: {demoId: LIVE_SCRIPT_DIAGNOSTICS_DEMO_ID, selected: LIVE_SCRIPT_DIAGNOSTICS_SOURCE, mode: 'production'},
  });
}

export function matchesLiveScriptDiagnosticsDemo(project: EditorProject, sample: EditorProject): boolean {
  return project.demoId === sample.demoId && project.engineProfile === sample.engineProfile &&
    Object.entries(sample.files).every(([path, content]) => project.files[path] === content);
}
