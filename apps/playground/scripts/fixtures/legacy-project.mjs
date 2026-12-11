import {defaultProject} from '../../src/project-templates.ts';
import {parseProject} from '../../src/project-model.ts';

export function legacyDefaultProject(runtime='godot',engineProfile='full-engine-v1') {
 const {files,selected,demoId}=defaultProject(runtime,engineProfile);
 delete files['/src/start.ts'];
 return parseProject({schemaVersion:3,runtime,engineProfile,files,entry:selected,selected,demoId,controls:{},mode:'production'});
}
