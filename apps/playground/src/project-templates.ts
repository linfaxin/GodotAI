import {parseProject,type EditorProject} from './project-model.ts';

function defaultFiles(runtime:'godot'|'react'):EditorProject['files'] {
 const native=runtime==='godot';
 const entry=native?'/src/Main.ts':'/src/App.tsx';
 const source=native?`import {Node2D,Label,Vector2} from "godot";

export default class Main extends Node2D {
  _ready() {
    const label=new Label();
    label.text="Hello Godot";
    label.position=new Vector2(32,32);
    this.add_child(label);
  }
}
`:`import React from "react";
import {EngineNode} from "@godot-js/react/engine";
import {Label} from "godot";

export default function App() {
  return <EngineNode ctor={Label} native={{text:"Hello React + Godot"}} />;
}
`;
 return {
  [entry]:source,
  ...(native?{'/main.tscn':'[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://src/Main.ts" id="1_main"]\n\n[node name="Main" type="Node2D"]\nscript = ExtResource("1_main")\n'}:{}),
  '/project.godot':`config_version=5\n\n[application]\nconfig/name="${native?'Godot':'React + Godot'} Playground"\n${native?'run/main_scene="res://main.tscn"\n':''}\n[display]\nwindow/size/viewport_width=960\nwindow/size/viewport_height=640\nwindow/stretch/mode="canvas_items"\n\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n`,
  '/package.json':JSON.stringify({private:true,...(native?{}:{dependencies:{react:'19.3.1','@godot-js/react':'0.1.0'}})},null,2),
  '/README.md':native?'# Godot Playground\n\nEdit src/Main.ts and run the native Godot scene in a Worker. Add .tscn, .tres and binary assets as normal project files.\n':'# React + Godot Playground\n\nEdit src/App.tsx. React and the native Godot engine run together in a Worker.\n',
 };
}

function reactStart(component:string,controls?:Readonly<Record<string,number>>):string {
 return `import React from "react";
import {createRoot, type EngineEntryCapability, type EngineRuntimeHost} from "@godot-js/react/engine";
import type {Node} from "godot";
import App from ${JSON.stringify(component)};
${controls?`\nconst controls = ${JSON.stringify(controls,null,2)};\n`:''}

export function start(ctx: {mount: Node; host?: EngineRuntimeHost; entry?: EngineEntryCapability}) {
  const root = createRoot(ctx.mount, {
    entry: ctx.entry,
    runtimeHost: ctx.host,
    onError(error, info) {
      let ownMessage: unknown;
      try {
        if (error && typeof error === "object") ownMessage = Object.getOwnPropertyDescriptor(error, "message")?.value;
      } catch {
        // A thrown object may reject inspection.
      }
      const message = typeof error === "string" ? error : typeof ownMessage === "string" ? ownMessage : "React callback failed";
      if (!ctx.host?.reportDiagnostic({...info, message: message.slice(0, 4096)})) {
        const log = info.kind === "caught" || info.kind === "recoverable" ? console.warn : console.error;
        log(message + (info.stack ? "\\n" + info.stack : ""));
      }
    },
  });
  const Component = App as React.ComponentType${controls?'<{ controls: Record<string, number> }>':''} | React.ReactElement;
  root.render(React.isValidElement(Component) ? Component : React.createElement(Component${controls?', { controls }':''}));
  root.flush();
  return () => root.shutdown();
}
`;
}

const reactLaunch={kind:'script',module:'res://src/start.ts',export:'start'} as const;

export function defaultProject(runtime:'godot'|'react'='godot',engineProfile='full-engine-v1'):EditorProject {
 const native=runtime==='godot',files=defaultFiles(runtime);
 if(!native)files['/src/start.ts']=reactStart('./App');
 return parseProject({schemaVersion:4,runtime:'engine',engineProfile,
  launch:native?{kind:'scene',source:'project'}:reactLaunch,files,
  editor:{demoId:native?'native':'react',selected:native?'/src/Main.ts':'/src/App.tsx',mode:'production'}});
}

export function newEngineReactProject(engineProfile='full-engine-v1', overrides: EditorProject['files'] = {}):EditorProject {
 return parseProject({schemaVersion:4,runtime:'engine',engineProfile,launch:reactLaunch,files:{
  '/src/start.ts':reactStart('./App'),
  '/src/App.tsx':`import React from "react";
import {EngineNode} from "@godot-js/react/engine";
import {Label} from "godot";

export default function App() {
  return <EngineNode ctor={Label} native={{text: "Hello React + Godot"}} />;
}
`,
  '/project.godot':'config_version=5\n\n[application]\nconfig/name="React engine project"\n\n[display]\nwindow/size/viewport_width=960\nwindow/size/viewport_height=640\n\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
  '/package.json':JSON.stringify({private:true,dependencies:{react:'19.3.1','@godot-js/react':'0.1.0'}},null,2),
  '/README.md':'# React engine project\n\nEdit src/App.tsx and run. src/start.ts mounts the component and registers shutdown with the project entry.\n',
  ...overrides,
 },editor:{selected:'/src/App.tsx',mode:'production',demoId:'engine-react'}});
}

export type StoreStarterFiles = Record<string, string>;

export function newReactStoreProject(engineProfile: string, starter: StoreStarterFiles): EditorProject {
 return newEngineReactProject(engineProfile,{
  ...starter,
  '/README.md':`Edit src/App.tsx for the rules, UI and assertions. Press Space once to add one. Holding it keeps the same count. Release and press again to reach two.

To change the increment, edit the onInput recipe and replay two presses. To add a toggle, declare \`active: boolean\` in State and initialize it with \`active: false\`. Update stateVersion and validateStoreCheckpoint when the Store shape changes. Remove validateStoreCheckpoint if restoration also needs state outside the Store. Edits require a new recording and do not inherit the built-in preview approval.

In a matching Full/debug Direct preview, start recording from the playtest panel before pressing Space. The archive captures the counter and its assertions on each logical step.
`,
 });
}

export function demoProject(demo:{id:string;file:string;source:string;name:string;hint:string;controls:readonly {key:string;value:number;min?:number;max?:number}[]},engineProfile='full-engine-v1'):EditorProject {
 const files=defaultFiles('react'),selected='/src/'+demo.file;
 const controls=Object.fromEntries(demo.controls.map(control=>[control.key,control.value]));
 delete files['/src/App.tsx'];
 files[selected]=demo.source;
 files['/src/start.ts']=reactStart('./'+demo.file.replace(/\.[jt]sx?$/,''),controls);
 files['/README.md']='# '+demo.name+'\n\n'+demo.hint+'\n\nReact and Godot run together in a Worker, using the native renderer and Godot resources.\n';
 return parseProject({schemaVersion:4,runtime:'engine',engineProfile,launch:reactLaunch,files,
  editor:{demoId:demo.id,demoApiVersion:1,selected,controls,mode:'production'}});
}

/** Upgrade a bundled example once, keeping its complete original document. */
export function migrateDemoProject(project:EditorProject,demo:Parameters<typeof demoProject>[0]):EditorProject {
 if(!project.migration?.removedRenderer||project.entry!=='/src/'+demo.file)return project;
 const next=demoProject(demo,project.engineProfile),controls={...next.controls,...project.controls};next.mode=project.mode;
 for(const control of demo.controls)controls[control.key]=Math.max(control.min??-Infinity,Math.min(control.max??Infinity,controls[control.key]));
 next.controls=controls;
 next.migration={...project.migration,removedRenderer:false};return next;
}
