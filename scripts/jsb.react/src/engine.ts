import * as React from 'react';
import ReconcilerFactory from './reconciler';
import {drainScheduler,schedulerHasReadyWork,schedulerWorkRevision,subscribeSchedulerWakeup} from './scheduler';
import {mapEngineStack} from './engine-source-map';
import {captureValue, nativeAlive, nativeCall, nativeIdentity, nativeReleaseState, propertyDescriptions, signalDescriptions, sameValue, sequence, writeNativeProperty, type NativePropertyWriter, type CapturedValue, type PropertyDescription} from './engine-native';
import type {NativeInterfaceToken} from './engine-native-interfaces';
import {engineNodeIntegration,type EngineNodeIntegration} from './engine-node-integration';
import {nativeInterfaceSchema} from './native-interface-contracts';

declare const require: (name: string) => any;
export type NativeConstructor<T extends object = any> = new (...args: any[]) => T;
type Equal<X,Y,A,B> = (<T>()=>T extends X?1:2) extends (<T>()=>T extends Y?1:2) ? A : B;
type WritableKeys<T> = {[K in keyof T]-?: Equal<{[P in K]:T[P]}, {-readonly[P in K]:T[P]}, K, never>}[keyof T];
type PropertyKeys<T> = {[K in WritableKeys<T>]-?: T[K] extends (...args: any[])=>any ? never : K}[WritableKeys<T>];
export type NativeProperties<T> = Partial<Pick<T, PropertyKeys<T>>> & {name?: string};
type SignalCallback<T> = T extends {emit: (...args: infer A)=>any} ? (...args: A)=>void : never;
export type NativeEvents<T> = {[K in keyof T as SignalCallback<T[K]> extends never ? never : K]?: SignalCallback<T[K]>};
export type ChildScope = 'react-managed'|'native-owned-opaque';
interface CommonNodeProps<T> {
  /** Public children are either reconciled by React or entirely native owned. */
  childScope?: ChildScope;
  native?: NativeProperties<T>;
  on?: NativeEvents<T>;
  children?: React.ReactNode;
  ref?: React.Ref<T>;
  nativeInterface?: NativeInterfaceToken;
  /** Private, branded integration used by generated component/template adapters. */
  __engineIntegration?:EngineNodeIntegration;
}
export interface EngineNodeProps<C extends NativeConstructor = NativeConstructor> extends CommonNodeProps<NoInfer<InstanceType<C>>> {
  ctor: C;
  args?: ConstructorParameters<C>;
  object?: never;
  ownership?: never;
}
export interface AdoptedNodeProps<N extends object = any> extends CommonNodeProps<NoInfer<N>> {
  object: N;
  ownership: 'adopt';
  ctor?: never;
  args?: never;
}
export interface EngineErrorInfo { kind:'uncaught'|'caught'|'recoverable'|'runtime'; componentStack?:string; stack?:string }
/** Structural project services injected by the bootstrap. The renderer does not
 * load the browser SDK or infer an entry from a process-wide global. */
export interface EngineRuntimeHost {
  readonly apiVersion: 1;
  readonly sessionId: string;
  readonly role: 'host'|'engine'|'script-worker';
  reportDiagnostic(value:{kind:'caught'|'recoverable'|'uncaught'|'runtime';message:string;stack?:string;componentStack?:string}):boolean;
  emitProjectEvent(value:Readonly<Record<string,unknown>>):boolean;
  bindProjectCommand(handler:(data:Record<string,unknown>)=>void|Promise<void>):()=>void;
}
/** Local entry capability supplied by start(ctx), never serialized to a Worker. */
export interface EngineEntryCapability {
  readonly apiVersion:1;readonly entryId:string;readonly epoch:string;
  readonly host:EngineRuntimeHost;readonly lifetime:{readonly cancelled:boolean};
  assertActive(host?:EngineRuntimeHost):void;
  attachCleanup(participant:EntryCleanupParticipant):()=>void;
  bindReactPlaytest?(store:object,participant:EntryCleanupParticipant,command:PlaytestCommand):EnginePlaytestChannel;
}
type PlaytestCommand=(data:Record<string,unknown>)=>void|PromiseLike<void>;
interface EnginePlaytestChannel {
  readonly purpose:'preview'|'capture'|'verify';
  ready():void; emit(value:Record<string,unknown>):boolean; dispose():void;
}
export interface EnginePlaytestBinding {
  readonly purpose:EnginePlaytestChannel['purpose'];
  readonly ready:Promise<void>;
  emit(value:object):boolean;
  present():Promise<void>;
  dispose():void;
}
export interface GameStoreReader<State> {
  getSnapshot():State;
  subscribe(listener:()=>void):()=>void;
}
export interface EngineNativeChange {kind:'structure'|'native-retired';objectId:string;parentId:string;sequence:string}
export interface EngineNativeReleaseDescriptor {node:object;parent:object|null;children:readonly object[];opaque:boolean}
export interface EngineNativeObservation {
  revision:string;sequence:string;mutationInProgress:boolean;overflow:boolean;sealed:boolean;wrongThread:boolean;
  changes:readonly EngineNativeChange[];
}
/** Private native adapter, injectable by host conformance fixtures. */
export interface EngineNativeRuntime {
  readonly abi:1;readonly observationAbi:number;readonly checkpointAbi?:number;readonly worldId:string;
  openScope():unknown;watch(scope:unknown,node:object):boolean;claim(scope:unknown,node:object):boolean;
  requestRelease(scope:unknown,node:object):boolean;relinquish(scope:unknown,node:object):boolean;
  closeScope(scope:unknown):{pending:number;retiring:number;quarantined:number;sealed:boolean};
  takeChanges(scope:unknown):EngineNativeObservation;
  checkpoint():{canCommitStructure:boolean;canDestroy:boolean};
  scheduleCheckpoint?(callback:()=>void):boolean;
  requestReleaseBatch?(scope:unknown,descriptors:readonly EngineNativeReleaseDescriptor[],frontier:readonly object[]):boolean;
}
export interface EngineSessionOptions {
  /** Additional engine-owned stage check. A true result never overrides physics. */
  canCommit?: ()=>boolean;
  /** Optional wakeup notification. Native release always uses the internal checkpoint. */
  requestPump?: ()=>void;
  /** Native host override; the engine bridge try_set_property is used by default. */
  writeProperty?: NativePropertyWriter;
}
export interface EngineRootOptions {
  godot?: any;
  session?: EngineSession;
  strictMode?: boolean;
  autoProcess?: boolean;
  budgetMs?: number;
  maxWork?: number;
  onError?: (error: unknown, info:EngineErrorInfo)=>void;
  publicName?: (nativeName: string)=>string;
  className?: (nativeName: string)=>string;
  runtimeHost?: EngineRuntimeHost;
  entry?: EngineEntryCapability;
  nativeRuntime?:EngineNativeRuntime;
  /** Entry-scoped admission without importing the browser/runtime package. */
  lifetime?: {readonly cancelled:boolean};
}
export interface EngineStats {
  state: 'running'|'faulted'|'disposing'|'disposed';
  prepared: number; created: number; adopted: number; freed: number; invalidations: number;
  releaseRequested: number; pendingReleases: number; orphaned: number;
  commits: number; connections: number; disconnects: number; liveRecords: number;
  /** Published business hosts; excludes retiring, orphaned and release-requested hosts. */
  publishedRecords:number;
  processHooks: number; physicsHooks: number; portals: number;
  cleanExit: boolean;
  auditRecordsVisited:number; retirementRecordsVisited:number; releaseRecordsVisited:number;
  publicationRecordsVisited:number; portalRecordsVisited:number;
  observationBatches:number; observationChanges:number; fullAudits:number;
  batchReleaseRequests:number;releaseFrontiers:number;
}
export interface EngineFrameToken {epoch:string|number;counter:number}
export interface EngineCloseResult {status:'complete'|'failed'|'unconfirmed';pendingReleases:number}
export interface EngineCloseProgress {status:'open'|'pending'|EngineCloseResult['status'];logicalDisposed:boolean;pendingReleases:number}
interface AutomaticFrameBudget extends EngineFrameToken {workVersion:number;schedulerVersion:number;remaining:number;until:number}
interface EntryCleanupParticipant {beginClose():void;tick():void;seal():void;close():Promise<void>}
interface RealmRuntimeBinding {
  role?:string;sessionId?:string;
  closeProgress?():{closing:boolean;accepting?:boolean};
  attachEntryCleanup?(host:EngineRuntimeHost,participant:EntryCleanupParticipant):boolean;
  detachEntryCleanup?(host:EngineRuntimeHost,participant:EntryCleanupParticipant):boolean;
}
type NodeProps = EngineNodeProps | AdoptedNodeProps;
type Status = 'materialized'|'published'|'retiring'|'release-requested'|'freed';
interface EventSlot { callback: (...args:any[])=>void; callable: any; active: boolean }
interface Instance {
  kind: 'instance'; root: EngineRoot; props: NodeProps; native?: any; identity?: string;
  children: Instance[]; parent?: Parent; status?: Status; invalidated: boolean; attached: boolean;
  scope: ChildScope; hidden: boolean; published: boolean; deletionReceipt: boolean; orphaned: boolean;
  wasInsideTree: boolean;nativeRetired:boolean; args: CapturedValue[];
  defaults: Map<string, CapturedValue>; values: Map<string, CapturedValue>; applied: Map<string, CapturedValue>; properties?: Map<string, PropertyDescription>;
  events: Map<string, EventSlot>; dependents: Set<Container>;
  releaseNativeInterface?:()=>void;
  releaseIntegration?:()=>void;
}
interface Container {kind:'container';root:EngineRoot;native:any;identity:string;children:Instance[];owner?:Instance}
type Parent = Instance|Container;
interface HiddenValue { identity:string; value:CapturedValue; root:EngineRoot; owner?:Instance }
const Context = React.createContext<EngineRoot|null>(null);
const owners = new WeakMap<object, Instance>();
const mounts = new WeakMap<object, Container>();
const sessions = new WeakMap<object, EngineSession>();
const nativeRuntimes = new WeakMap<object,EngineNativeRuntime>();
const playtestViews = new WeakMap<EnginePlaytestBinding,{
  root:EngineRoot; getVersion:()=>number; getSnapshot:()=>unknown;
  subscribe:(listener:()=>void)=>()=>void; committed(version:number,snapshot:unknown):void;
}>();
const noop = ()=>{};
const emptyContext = {};
const error = (code:string,text:string)=>new Error(`${code}: ${text}`);
const intrinsicStackGetter=Object.getOwnPropertyDescriptor(new Error(),'stack')?.get;
function safeErrorStack(value:unknown):string|undefined {
  if(!value||(typeof value!=='object'&&typeof value!=='function'))return undefined;
  try{
    const descriptor=Object.getOwnPropertyDescriptor(value,'stack');
    const stack=descriptor&&'value'in descriptor?descriptor.value:descriptor?.get&&descriptor.get===intrinsicStackGetter&&['message','name'].every(key=>{const field=Object.getOwnPropertyDescriptor(value,key);return !field||'value'in field;})?intrinsicStackGetter!.call(value):undefined;
    return typeof stack==='string'?stack:undefined;
  }catch{return undefined;}
}
function safeErrorMessage(value:unknown):string {
  if(typeof value==='string')return value.slice(0,4096);
  try{const descriptor=value&&(typeof value==='object'||typeof value==='function')?Object.getOwnPropertyDescriptor(value,'message'):undefined;if(descriptor&&'value'in descriptor&&typeof descriptor.value==='string')return descriptor.value.slice(0,4096);}catch{}
  return 'Engine callback failed';
}
// The pinned reconciler and scheduler are singletons in this JavaScript realm.
const rendererMicrotasks:Array<()=>void> = [];
const rendererTimers = new Map<number,{at:number;callback:()=>void}>();
let rendererTimerSerial=0, rendererDepth=0, realmPhysicsDepth=0, rendererIngressVersion=0,sessionSerial=0;
function rendererCall<T>(callback:()=>T):T { rendererDepth++;try{return callback();}finally{rendererDepth--;} }
function nativeChildren(object:any):any[] { return sequence(nativeCall(object,'get_children')); }
function alive(godot:any,object:any,identity:string):boolean { try{return nativeAlive(godot,object)&&nativeIdentity(object)===identity;}catch{return false;} }

/** One session owns stage permission and scheduling for every root in its realm. */
export class EngineSession {
  readonly godot:any;
  readonly options:EngineSessionOptions;
  private readonly roots=new Set<EngineRoot>();
  private readonly releasingRoots=new Set<EngineRoot>();
  private schedulerUnsubscribe:(()=>void)|undefined;
  readonly frameEpoch=++sessionSerial;
  private workVersion=0;
  private readonly automaticFrames=new Map<'process'|'physics',AutomaticFrameBudget>();
  private readonly hiddenValues=new Map<any,HiddenValue>();
  private permission=0;
  private pumping=false;
  private scheduled=false;
  private releaseCheckpoint=false;
  private nativeDepth=0;
  private callbackDepth=0;
  private validation=new Map<Instance,boolean>();
  private visibilityDirty=false;
  constructor(godot:any,options:EngineSessionOptions={}) { this.godot=godot;this.options=options; }
  static for(godot:any):EngineSession {
    let session=sessions.get(godot);
    if(!session){session=new EngineSession(godot);sessions.set(godot,session);}
    return session;
  }
  /** React phase permission never authorizes otherwise illegal raw Godot calls. */
  canCommit():boolean {
    if(realmPhysicsDepth)return false;
    const engine=this.godot.Engine??this.godot.engine;
    const check=engine?.is_in_physics_frame??engine?.isInPhysicsFrame;
    try {
      if(typeof check==='function'&&check.call(engine))return false;
      const native=nativeRuntimes.get(this.godot);
      if(native&&native.checkpoint().canCommitStructure!==true)return false;
      return this.options.canCommit?.()!==false;
    }catch{return false;}
  }
  hasPermission():boolean {return this.permission>0&&this.canCommit();}
  runSafe<T>(callback:()=>T):T|undefined {
    if(!this.canCommit())return undefined;
    this.permission++;
    try{return callback();}finally{this.permission--;}
  }
  /** Hosts may use this around engine physics callbacks, including other roots. */
  runPhysics<T>(callback:()=>T):T {realmPhysicsDepth++;try{return callback();}finally{realmPhysicsDepth--;}}
  /** Native callbacks can enqueue work, but releasing their native stack is deferred. */
  runNativeCallback<T>(callback:()=>T,requestWork=true):T {
    this.nativeDepth++;
    try{return callback();}finally{this.nativeDepth--;if(requestWork)this.requestPump();}
  }
  register(root:EngineRoot):void {
    // Multiple EngineSession objects for one native world would split permission.
    const established=sessions.get(this.godot);
    if(established&&established!==this&&(established.roots.size||established.releasingRoots.size))throw error('E_ENGINE_SESSION','A native world already has an active or releasing session');
    sessions.set(this.godot,this);this.roots.add(root);
    this.workVersion++;
    this.schedulerUnsubscribe??=subscribeSchedulerWakeup(()=>this.requestPump(false));
  }
  requestPump(notifyHost=true):void {
    this.workVersion++;
    if(this.scheduled)return;
    this.scheduled=true;
    // Web owns a native ticket only after the enclosing JS/WASM stack returns.
    // Native VMs already own their explicit microtask checkpoint.
    const pump=()=>{
      this.scheduled=false;
      if((!this.roots.size&&!this.releasingRoots.size)||!this.canCommit())return;
      this.releaseCheckpoint=true;
      try{this.pump();}catch(value){for(const root of this.roots)root.failSession(value);}
      finally{this.releaseCheckpoint=false;}
    };
    const native=nativeRuntimes.get(this.godot);
    try{
      if(native?.scheduleCheckpoint){
        if(!native.scheduleCheckpoint(pump))throw error('E_NATIVE_CHECKPOINT_SCHEDULE','Native owner refused the release checkpoint');
      }else void Promise.resolve().then(pump);
    }catch(value){this.scheduled=false;throw value;}
    if(notifyHost)this.options.requestPump?.();
  }
  /** Raw frame callbacks may mutate Godot without going through React. */
  noteExternalWork():void {this.workVersion++;this.invalidateValidation();}
  /** Only automatic maintenance is coalesced; explicit pumps always inspect. */
  prepareAutomaticFrame(phase:'process'|'physics',token:EngineFrameToken,fresh=false):void {
    let frame=this.automaticFrames.get(phase);
    if(!frame||frame.epoch!==token.epoch||frame.counter!==token.counter){
      frame={...token,workVersion:-1,schedulerVersion:-1,remaining:Math.max(1,...[...this.roots].map(root=>root.options.maxWork??1000)),until:Date.now()+Math.min(5,...[...this.roots].map(root=>root.options.budgetMs??5))};
      this.automaticFrames.set(phase,frame);
    }
    const version=this.workVersion+rendererIngressVersion,schedulerVersion=schedulerWorkRevision();
    const ready=rendererMicrotasks.length>0||[...rendererTimers.values()].some(timer=>timer.at<=Date.now())||schedulerHasReadyWork()||[...this.roots].some(root=>root.hasPending()||root.hasEvents());
    if(!fresh&&frame.workVersion===version&&frame.schedulerVersion===schedulerVersion&&!ready)return;
    if(frame.remaining<=0)return;
    if(!this.pumpWork(frame))return;
    frame.workVersion=this.workVersion+rendererIngressVersion;frame.schedulerVersion=schedulerWorkRevision();
  }
  invalidateValidation():void {this.validation.clear();}
  validate(record:Instance):boolean {
    const cached=this.validation.get(record);if(cached!==undefined)return cached;
    let valid=!record.invalidated&&!record.orphaned&&record.status!=='freed'&&!!record.native&&!!record.identity&&alive(this.godot,record.native,record.identity);
    if(valid&&record.attached&&record.parent){
      const parent=record.parent;
      valid=parent.kind==='instance'?this.validate(parent):alive(this.godot,parent.native,parent.identity);
      if(valid)valid=nativeCall(record.native,'get_parent')===parent.native;
    }
    if(valid&&record.status==='retiring'&&!record.attached)valid=!nativeCall(record.native,'get_parent');
    this.validation.set(record,valid);
    return valid;
  }
  markVisibilityDirty():void {this.visibilityDirty=true;}
  refreshVisibility():void {
    if(!this.visibilityDirty)return;
    this.visibilityDirty=false;
    const wanted=new Set<any>(),visited=new Set<any>();
    const visit=(object:any,hidden:boolean,root:EngineRoot)=>{
      if(visited.has(object)||!nativeAlive(this.godot,object))return;
      visited.add(object);
      const record=owners.get(object);
      if(record?.orphaned)return;
      hidden=hidden||!!record?.hidden;
      if(hidden){
        const properties=record?.properties??propertyDescriptions(object,root.memberName);
        if(properties.has('visible')){
          wanted.add(object);
          const previous=this.hiddenValues.get(object);
          if(!previous)this.hiddenValues.set(object,{identity:nativeIdentity(object),value:captureValue(this.godot,nativeCall(object,'get','visible'),root.typeName),root,owner:record??this.owningAncestor(object)});
          root.writeProperty(object,'visible',false);
        }
      }
      for(const child of nativeChildren(object))visit(child,hidden,root);
    };
    const entries:Array<{object:any;root:EngineRoot}>=[];
    for(const root of this.roots){
      entries.push({object:root.container.native,root});
      for(const container of root.portalContainers())entries.push({object:container.native,root});
    }
    // Native ancestors first; overlapping portal mounts are visited just once.
    const depth=(object:any)=>{if(!nativeAlive(this.godot,object))return 0;let n=0;const seen=new Set<any>();for(let parent=nativeCall(object,'get_parent');parent;parent=nativeCall(parent,'get_parent')){if(seen.has(parent))break;seen.add(parent);n++;}return n;};
    entries.sort((a,b)=>depth(a.object)-depth(b.object));
    for(const entry of entries)visit(entry.object,false,entry.root);
    for(const [object,stored]of this.hiddenValues){
      if(wanted.has(object))continue;
      this.hiddenValues.delete(object);
      if(!alive(this.godot,object,stored.identity)||stored.owner?.orphaned||owners.get(object)?.orphaned)continue;
      const target=owners.get(object)?.values.get('visible')??stored.value;
      stored.root.writeProperty(object,'visible',target.value);
    }
  }
  hiddenBaseline(object:any):CapturedValue|undefined {return this.hiddenValues.get(object)?.value;}
  updateHiddenBaseline(object:any,value:CapturedValue):void {const stored=this.hiddenValues.get(object);if(stored)stored.value=value;}
  isHidden(object:any):boolean {return this.hiddenValues.has(object);}
  owningAncestor(object:any):Instance|undefined {
    const visited=new Set<any>();
    for(let parent=nativeCall(object,'get_parent');parent;parent=nativeCall(parent,'get_parent')){
      if(visited.has(parent))throw error('E_ENGINE_CYCLE','Cyclic native ancestry');
      visited.add(parent);const owner=owners.get(parent);if(owner)return owner;
    }
    return undefined;
  }
  registerPortalDependency(owner:Instance,container:Container):void {
    if(owner.root!==container.root){
      const pending=[container.root],visited=new Set<EngineRoot>();
      while(pending.length){
        const root=pending.pop()!;
        if(root===owner.root)throw error('E_ENGINE_PORTAL_CYCLE','Portal owner dependencies must be acyclic');
        if(visited.has(root))continue;visited.add(root);
        for(const next of root.dependencyRoots())pending.push(next);
      }
    }
    owner.dependents.add(container);
  }
  pump():void {this.pumpWork();}
  private pumpWork(frame?:AutomaticFrameBudget):boolean {
    if(!this.roots.size&&!this.releasingRoots.size)return false;
    if(this.pumping||rendererDepth||this.callbackDepth||!this.canCommit())return false;
    return this.runSafe(()=>{
      this.pumping=true;
      let remaining=frame?.remaining??Math.max(1,...[...this.roots].map(root=>root.options.maxWork??1000));
      try{
        this.reapCloseRoots();
        for(let pass=0;pass<100;pass++){
          this.invalidateValidation();
          let work=false;
          for(const root of [...this.roots]){root.reapReleased();root.audit();work=root.performPending()||work;}
          for(const [id,timer]of rendererTimers)if(timer.at<=Date.now()&&(!frame||remaining>0)){
            rendererTimers.delete(id);rendererCall(timer.callback);work=true;
            if(--remaining<0)throw error('E_ENGINE_BUDGET','Renderer timers did not settle');
          }
          while(rendererMicrotasks.length&&(!frame||remaining>0)){
            if(--remaining<0)throw error('E_ENGINE_BUDGET','React microtasks did not settle');
            rendererCall(rendererMicrotasks.shift()!);work=true;
          }
          for(const root of [...this.roots])while(root.hasEvents()&&(!frame||remaining>0)){
            if(--remaining<0)throw error('E_ENGINE_BUDGET','Signal callbacks did not settle');
            this.callbackDepth++;try{root.deliverEvent();}finally{this.callbackDepth--;}
            work=true;
          }
          const budget=frame?Math.max(0,frame.until-Date.now()):Math.min(5,...[...this.roots].map(root=>root.options.budgetMs??5));
          this.invalidateValidation();
          const tasks=frame&&remaining<=0?0:rendererCall(()=>drainScheduler(budget,Math.max(1,remaining)));
          remaining-=tasks;work=!!tasks||work;
          for(const root of [...this.roots])root.publishReferences();
          const passive=rendererCall(()=>EngineRoot.flushPassiveEffects());
          work=passive||work;
          for(const root of [...this.roots]){root.publishReferences();root.maintain();}
          this.refreshVisibility();
          this.invalidateValidation();
          for(const root of [...this.roots]){
            root.audit();root.closeDependentPortals();
            if(!this.nativeDepth)root.releaseRetired();
            root.finishShutdown();
            if(!this.releaseCheckpoint&&root.hasRetirements())this.requestPump();
          }
          this.reapCloseRoots();
          if(!work&&!rendererMicrotasks.length&&![...this.roots].some(root=>root.hasPending()))break;
          if(frame&&remaining<=0)break;
          if(remaining<0)throw error('E_ENGINE_BUDGET','React work did not settle');
        }
        return true;
      }finally{if(frame)frame.remaining=Math.max(0,remaining);this.pumping=false;}
    })===true;
  }
  /** Close progression never dispatches process/physics frame subscriptions. */
  drainClose():void {this.pump();}
  private reapCloseRoots():void {for(const root of [...this.releasingRoots]){root.reapReleased();root.refreshCloseResult();if(root.getCloseProgress().status!=='pending')this.releasingRoots.delete(root);}this.releaseSchedulerIfIdle();}
  private releaseSchedulerIfIdle():void {if(!this.roots.size&&!this.releasingRoots.size){this.schedulerUnsubscribe?.();this.schedulerUnsubscribe=undefined;}}
  releaseAllowed():boolean {
    if(!this.releaseCheckpoint||!this.hasPermission()||rendererDepth||this.nativeDepth||this.callbackDepth)return false;
    const native=nativeRuntimes.get(this.godot);
    return !native||native.checkpointAbi===1&&native.checkpoint().canDestroy===true;
  }
  forget(root:EngineRoot):void {this.roots.delete(root);if(root.getCloseProgress().pendingReleases)this.releasingRoots.add(root);this.workVersion++;this.invalidateValidation();this.releaseSchedulerIfIdle();}
  forgetSealed(root:EngineRoot):void {this.roots.delete(root);this.releasingRoots.delete(root);this.workVersion++;this.invalidateValidation();this.releaseSchedulerIfIdle();}
  completeRelease(root:EngineRoot):void {this.releasingRoots.delete(root);this.releaseSchedulerIfIdle();}
}

export function EngineNode<C extends NativeConstructor>(props:EngineNodeProps<C>):React.ReactElement;
export function EngineNode<N extends object>(props:AdoptedNodeProps<N>):React.ReactElement;
// React.createElement erases an unspecialized generic component. Keep its
// constructor/adoption union available; JSX and explicit props instantiation
// retain the relationship between ctor/object and native/on/ref.
export function EngineNode<C extends NativeConstructor = NativeConstructor,N extends object = any>(props:EngineNodeProps<C>|AdoptedNodeProps<N>):React.ReactElement;
export function EngineNode(props:EngineNodeProps|AdoptedNodeProps):React.ReactElement {
  return React.createElement('godot-engine-node',props as any);
}
export function createNativeComponent<C extends NativeConstructor>(ctor:C):(props:Omit<EngineNodeProps<C>,'ctor'>)=>React.ReactElement {
  const component=(props:Omit<EngineNodeProps<C>,'ctor'>)=>React.createElement(EngineNode as any,{...props,ctor});
  Object.defineProperty(component,'displayName',{value:`Godot(${ctor.name||'Node'})`});return component;
}
export function useFrame(phase:'process'|'physics',callback:(delta:number)=>void):void {
  const root=React.useContext(Context);
  if(!root)throw error('E_ENGINE_CONTEXT','useFrame requires an engine root');
  const latest=React.useRef(callback);
  // A suspended/abandoned render must not replace the active native callback.
  React.useLayoutEffect(()=>{latest.current=callback;});
  React.useLayoutEffect(()=>root.subscribeFrame(phase,delta=>latest.current(delta)),[root,phase]);
}

/** Returns the services of this root's entry, including an absent native host. */
export function useRuntimeHost():EngineRuntimeHost|undefined {
  const root=React.useContext(Context);
  if(!root)throw error('E_ENGINE_CONTEXT','useRuntimeHost requires an engine root');
  return root.options.runtimeHost;
}

/** Internal hook shared with engine-native interface adapters. */
export function getCurrentEngineRoot():EngineRoot|null {return React.useContext(Context);}

/** Subscribes to a stable selection of an immutable game Store snapshot. */
export function useGameStore<State,Selection>(reader:GameStoreReader<State>,selector:(state:State)=>Selection):Selection {
  const previous=React.useRef<{selection:Selection}|undefined>(undefined);
  const subscribe=React.useCallback((listener:()=>void)=>reader.subscribe(listener),[reader]);
  const getSelection=React.useMemo(()=>{
    let cached:{snapshot:State;selection:Selection}|undefined;
    return ()=>{
      const snapshot=reader.getSnapshot();
      if(cached&&Object.is(cached.snapshot,snapshot))return cached.selection;
      const selection=selector(snapshot), shared=cached??previous.current;
      cached={snapshot,selection:shared&&Object.is(shared.selection,selection)?shared.selection:selection};
      return cached.selection;
    };
  },[reader,selector]);
  const selection=React.useSyncExternalStore(subscribe,getSelection);
  React.useEffect(()=>{previous.current={selection};},[selection]);
  return selection;
}

/** Place inside the visible projection managed by the bound engine root. */
export function usePlaytestPresentation(binding:EnginePlaytestBinding):void {
  const root=React.useContext(Context),view=playtestViews.get(binding);
  if(!view||root!==view.root)throw error('E_ENGINE_PLAYTEST_ROOT','Presentation requires the bound engine root');
  const version=React.useSyncExternalStore(view.subscribe,view.getVersion),snapshot=view.getSnapshot();
  React.useLayoutEffect(()=>{view.committed(version,snapshot);},[view,version,snapshot]);
}

export class EngineRoot {
  private static sharedRenderer:any;
  readonly godot:any;
  readonly options:EngineRootOptions;
  readonly session:EngineSession;
  readonly container:Container;
  readonly memberName:(name:string)=>string;
  readonly typeName:(name:string)=>string;
  readonly runtimeManagedCleanup:boolean=false;
  private state:EngineStats['state']='running';
  private committing=false;
  private pendingRender:{element:React.ReactNode}|undefined;
  private pendingShutdown=false;
  private shutdownStarted=false;
  private fiber:any;
  private renderer:any;
  private readonly errors:unknown[]=[];
  private readonly records=new Set<Instance>();
  private readonly liveRecords=new Set<Instance>();
  private readonly publishedRecords=new Set<Instance>();
  private readonly unpublishedRecords=new Set<Instance>();
  private readonly retiringRecords=new Set<Instance>();
  private readonly pendingReleaseRecords=new Set<Instance>();
  private readonly orphanedRecords=new Set<Instance>();
  private readonly nativeRecords=new Map<string,Instance>();
  private readonly dirtyRecords=new Set<Instance>();
  private readonly nativeRuntime?:EngineNativeRuntime;
  private nativeScope?:unknown;
  private observationReady=false;
  private observationRevision?:string;
  private retirementAuditRequired=false;
  private readonly portals=new Map<object,Container>();
  private readonly frames={process:new Set<(delta:number)=>void>(),physics:new Set<(delta:number)=>void>()};
  private readonly events:Array<()=>void>=[];
  private readonly automatic:Array<()=>void>=[];
  private readonly counters={prepared:0,created:0,adopted:0,freed:0,invalidations:0,releaseRequested:0,orphaned:0,commits:0,connections:0,disconnects:0,auditRecordsVisited:0,retirementRecordsVisited:0,releaseRecordsVisited:0,publicationRecordsVisited:0,portalRecordsVisited:0,observationBatches:0,observationChanges:0,fullAudits:0,batchReleaseRequests:0,releaseFrontiers:0};
  private readonly shutdownCallbacks=new Set<()=>void>();
  private entryParticipant?:EntryCleanupParticipant;
  private playtestBinding?:EnginePlaytestBinding;
  private readonly commitCallbacks=new Set<()=>void>();
  private readonly logicalDisposeCallbacks=new Set<()=>void>();
  private logicalDisposeNotified=false;
  private readonly publicationCallbacks=new Set<()=>void>();
  private readonly maintenanceCallbacks=new Set<()=>void>();
  private publicationPending=false;
  private cleanExit=true;
  private nativeSealed=false;
  private closePromise:Promise<EngineCloseResult>|undefined;
  private resolveClose:((result:EngineCloseResult)=>void)|undefined;
  private closeResult:Readonly<EngineCloseResult>|undefined;
  private detachEntryCleanup:(()=>void)|undefined;
  private readonly automaticFrames=new Map<'process'|'physics',EngineFrameToken>();
  constructor(containerNativeNode:object,options:EngineRootOptions={}) {
    const entry=options.entry;
    if(entry){
      entry.assertActive(options.runtimeHost??entry.host);
      if(entry.host.role!=='engine')throw error('E_ENGINE_ROLE','Only an engine entry can own native roots');
    }
    // Explicit entry capabilities never discover a global runtime owner.
    const binding=entry?undefined:(globalThis as unknown as {__godotjsRuntimeHost?:RealmRuntimeBinding}).__godotjsRuntimeHost;
    if((binding?.role!==undefined&&binding.role!=='engine')||(options.runtimeHost?.role!==undefined&&options.runtimeHost.role!=='engine'))throw error('E_ENGINE_ROLE','Only the engine realm can own native roots');
    let internal:any;try{internal=require('godot-jsb').internal;}catch{}
    if(entry){
      const validate=internal?.validate_entry_capability;
      if(typeof validate==='function'&&validate.call(internal,entry,options.runtimeHost??entry.host)!==true)throw error('E_ENGINE_ENTRY','Entry capability does not belong to the native environment');
      if(options.lifetime&&options.lifetime!==entry.lifetime)throw error('E_ENGINE_ENTRY','Entry and lifetime must belong to the same project');
      options={...options,runtimeHost:entry.host,lifetime:entry.lifetime};
    }
    const admission=binding?.role==='engine'?binding.closeProgress?.():undefined;
    if(options.lifetime?.cancelled||admission?.closing||admission?.accepting===false)throw error('E_ENGINE_CLOSING','The project entry or native session is closing');
    this.options=options;this.godot=options.godot??options.session?.godot??require('godot');
    this.session=options.session??EngineSession.for(this.godot);
    if(this.session.godot!==this.godot)throw error('E_ENGINE_SESSION','Root and session must share one native world');
    if(!nativeAlive(this.godot,containerNativeNode)||!nativeCall(containerNativeNode,'is_class','Node'))throw error('E_ENGINE_CONTAINER','Expected a live native Node');
    if(mounts.has(containerNativeNode)||owners.has(containerNativeNode))throw error('E_ENGINE_OWNERSHIP','Node is already managed');
    if(this.session.owningAncestor(containerNativeNode))throw error('E_ENGINE_NESTED_ROOT','Use a registered portal beneath an owned native subtree');
    this.container={kind:'container',root:this,native:containerNativeNode,identity:nativeIdentity(containerNativeNode),children:[]};
    const acquireWorld=internal?.acquire_renderer_world??internal?.acquireRendererWorld;
    if(typeof acquireWorld==='function')acquireWorld.call(internal,'engine');
    if(options.nativeRuntime&&internal?.native_runtime?.abi===1&&options.nativeRuntime!==internal.native_runtime)throw error('E_ENGINE_NATIVE_ABI','The native runtime adapter cannot be replaced in a live engine environment');
    const native=options.nativeRuntime??internal?.native_runtime;
    if(native?.abi===1){
      if(typeof native.worldId!=='string'||!native.worldId)throw error('E_ENGINE_NATIVE_ABI','Native world identity is required');
      for(const method of ['openScope','watch','claim','requestRelease','relinquish','closeScope','takeChanges','checkpoint'])if(typeof native[method]!=='function')throw error('E_ENGINE_NATIVE_ABI',`Native runtime lacks ${method}`);
      const established=nativeRuntimes.get(this.godot);
      if(established&&established.worldId!==native.worldId)throw error('E_ENGINE_SESSION','Native world identity changed without replacing its Godot module');
      this.nativeRuntime=native;nativeRuntimes.set(this.godot,native);
    }
    const names=internal?.names;
    this.memberName=options.publicName??(names?(name:string)=>names.get_member(name):(name:string)=>name);
    this.typeName=options.className??(names?(name:string)=>names.get_class(name):(name:string)=>name);
    try{
      if(this.nativeRuntime){this.nativeScope=this.nativeRuntime.openScope();this.nativeRuntime.watch(this.nativeScope,containerNativeNode);}
      this.renderer=EngineRoot.sharedRenderer??=EngineRoot.createRenderer();
      const report=(kind:EngineErrorInfo['kind'])=>(value:unknown,info?:{componentStack?:string})=>this.recordError(value,{kind,componentStack:info?.componentStack});
      this.fiber=this.renderer.createContainer(this.container,1,null,!!options.strictMode,null,'godot-',report('uncaught'),report('caught'),report('recoverable'),null);
      this.session.register(this);mounts.set(containerNativeNode,this.container);
      if(entry||(options.runtimeHost&&binding?.role==='engine'&&binding.attachEntryCleanup)){
        const participant:EntryCleanupParticipant={
          beginClose:()=>this.requestShutdown(),tick:()=>this.session.drainClose(),seal:()=>{this.sealClose();},
          close:async()=>{const result=await this.close();if(result.status!=='complete')throw error('E_ENGINE_CLEANUP',`Native root cleanup ${result.status}`);},
        };
        if(entry){this.detachEntryCleanup=entry.attachCleanup(participant);this.entryParticipant=participant;this.runtimeManagedCleanup=true;}
        else {
          this.runtimeManagedCleanup=binding!.attachEntryCleanup!(options.runtimeHost!,participant);
          this.detachEntryCleanup=()=>{binding!.detachEntryCleanup?.(options.runtimeHost!,participant);};
        }
        if(!this.runtimeManagedCleanup)throw error('E_ENGINE_ENTRY','Runtime host does not belong to an active project entry');
      }
      if(options.autoProcess!==false)this.installAutomaticProcessing();
    }catch(value){
      // No project render has been admitted yet. Roll back reservations now so
      // a failed attachment/automatic-driver setup cannot strand this mount.
      this.nativeSealed=true;this.state='disposed';
      for(const dispose of this.automatic.splice(0))try{dispose();}catch{}
      try{this.detachEntryCleanup?.();}catch{}this.detachEntryCleanup=undefined;
      if(this.nativeRuntime&&this.nativeScope!==undefined)try{this.nativeRuntime.closeScope(this.nativeScope);}catch{}
      this.nativeScope=undefined;
      if(mounts.get(containerNativeNode)===this.container)mounts.delete(containerNativeNode);
      this.session.forgetSealed(this);throw value;
    }
  }
  recordError(value:unknown,info:EngineErrorInfo={kind:'runtime'}):void {
    this.errors.push(value);
    if(this.pendingShutdown&&!this.closeResult&&(info.kind==='runtime'||info.kind==='uncaught'))this.cleanExit=false;
    try{
      const stack=this.nativeSealed||this.closeResult?undefined:safeErrorStack(value)?.slice(0,32768);
      if(!this.nativeSealed&&!this.closeResult&&typeof stack==='string')info={...info,stack:mapEngineStack(stack,file=>{
        const access=this.godot[this.typeName('FileAccess')];
        return access&&nativeCall(access,'file_exists',file)?String(nativeCall(access,'get_file_as_string',file)):undefined;
      })};
    }catch{}
    try{if(this.options.onError)this.options.onError(value,info);else (info.kind==='caught'||info.kind==='recoverable'?console.warn:console.error)(safeErrorMessage(value)+(info.stack?'\n'+info.stack:''));}catch(callbackError){this.errors.push(callbackError);}
  }
  private fault(value:unknown):void {
    if(this.state==='disposed')return;
    if(!this.pendingShutdown)this.recordError(value);
    this.cleanExit=false;this.state=this.shutdownStarted?'disposing':'faulted';this.pendingShutdown=true;this.pendingRender=undefined;
    this.notifyShutdown();
    this.session.requestPump();
  }
  /** A session checkpoint failure cannot leave a running, clean root. */
  failSession(value:unknown):void {if(this.pendingShutdown)this.recordError(value);this.fault(value);}
  getErrors():readonly unknown[] {return [...this.errors];}
  getStats():EngineStats {
    if(!this.nativeSealed)this.reapReleased();
    return {...this.counters,state:this.state,pendingReleases:this.pendingReleaseRecords.size,
      liveRecords:this.liveRecords.size,publishedRecords:this.publishedRecords.size,
      processHooks:this.frames.process.size,physicsHooks:this.frames.physics.size,portals:this.portals.size,cleanExit:this.cleanExit};
  }
  portalContainers():Iterable<Container> {return this.portals.values();}
  isNativeOwned(object:object):boolean {const record=owners.get(object);this.session.invalidateValidation();return !this.nativeSealed&&!this.pendingShutdown&&this.state==='running'&&!!record&&record.root===this&&!record.orphaned&&this.valid(record);}
  isNativeReadable(object:object):boolean {const record=owners.get(object);this.session.invalidateValidation();return !this.nativeSealed&&!!record&&record.root===this&&!record.orphaned&&record.status!=='freed'&&record.status!=='release-requested'&&this.valid(record);}
  /** Native domain adapters must validate this opaque scope again in C++. */
  nativeOperationContext(object?:object):Readonly<{scope:unknown;worldId:string}> {
    if(this.nativeSealed||this.pendingShutdown||this.state!=='running'||object&&!this.isNativeOwned(object)||!this.nativeRuntime||this.nativeScope===undefined)throw error('E_ENGINE_OWNERSHIP','A native operation requires an active renderer scope and claimed object');
    return Object.freeze({scope:this.nativeScope,worldId:this.nativeRuntime.worldId});
  }
  /** Facts-only seal callbacks revoke JS admission without entering native state. */
  nativeCleanupAvailable():boolean {return !this.nativeSealed;}
  nativeReadOperationContext(object:object):Readonly<{scope:unknown;worldId:string}> {
    if(!this.isNativeReadable(object)||!this.nativeRuntime||this.nativeScope===undefined)throw error('E_ENGINE_OWNERSHIP','A native read requires an active claimed object');
    return Object.freeze({scope:this.nativeScope,worldId:this.nativeRuntime.worldId});
  }
  onShutdown(callback:()=>void):()=>void {
    if(typeof callback!=='function')throw error('E_ENGINE_CLEANUP','Shutdown callback must be a function');
    if(this.pendingShutdown||this.nativeSealed||this.state==='disposed'){callback();return noop;}
    this.shutdownCallbacks.add(callback);return ()=>{this.shutdownCallbacks.delete(callback);};
  }
  bindPlaytest(store:GameStoreReader<unknown>,command:PlaytestCommand):EnginePlaytestBinding {
    if(this.state!=='running'||this.pendingShutdown||this.playtestBinding||typeof store?.getSnapshot!=='function'||
      typeof store.subscribe!=='function'||typeof command!=='function')
      throw error('E_ENGINE_PLAYTEST_ROOT','Playtest requires one live root and its Store');
    const entry=this.options.entry,host=this.options.runtimeHost;
    entry?.assertActive(host);
    const channel=this.entryParticipant?entry?.bindReactPlaytest?.(store,this.entryParticipant,command):undefined;
    const unbind=channel?undefined:host?.bindProjectCommand(async data=>{await command(data);});
    const listeners=new Set<()=>void>();
    let disposed=false,version=0,initial=false,detachShutdown=noop;
    let pending:{version:number;snapshot:unknown;complete:()=>void;reject:(reason:Error)=>void}|undefined;
    let resolveReady!:()=>void,rejectReady!:(reason:Error)=>void;
    const ready=new Promise<void>((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
    void ready.catch(noop);
    const binding:EnginePlaytestBinding=Object.freeze({
      purpose:channel?.purpose??'preview',ready,
      emit:(value:object)=>!disposed&&(channel?channel.emit(value as Record<string,unknown>):host?.emitProjectEvent(value as Record<string,unknown>)??false),
      present:()=>new Promise<void>((complete,reject)=>{
        if(disposed||pending){reject(error('E_ENGINE_PLAYTEST_PRESENTATION','Root has closed or is already presenting'));return;}
        pending={version:++version,snapshot:store.getSnapshot(),complete,reject};
        try{
          for(const listener of [...listeners])listener();
          this.session.requestPump();
        }catch(cause){pending=undefined;reject(cause);}
      }),
      dispose:()=>{
        if(disposed)return;
        disposed=true;detachShutdown();channel?.dispose();unbind?.();listeners.clear();
        const reason=error('E_ENGINE_PLAYTEST_ROOT','Playtest root has closed');
        rejectReady(reason);pending?.reject(reason);pending=undefined;
        this.playtestBinding=undefined;
      },
    });
    this.playtestBinding=binding;
    detachShutdown=this.onShutdown(binding.dispose);
    playtestViews.set(binding,{
      root:this,getVersion:()=>version,getSnapshot:()=>store.getSnapshot(),
      subscribe:listener=>{listeners.add(listener);return ()=>{listeners.delete(listener);};},
      committed:(committed,snapshot)=>{
        if(disposed||committed!==version||this.state!=='running'||this.pendingShutdown)return;
        if(!initial){initial=true;channel?.ready();resolveReady();}
        if(pending?.version===committed){
          const receipt=pending;pending=undefined;
          if(Object.is(receipt.snapshot,snapshot)&&Object.is(snapshot,store.getSnapshot()))receipt.complete();
          else receipt.reject(error('E_ENGINE_PLAYTEST_PRESENTATION','The Store changed during presentation'));
        }
      },
    });
    return binding;
  }
  /** Generated domain bindings run after all native structural commit writes. */
  onCommit(callback:()=>void):()=>void {if(typeof callback!=='function')throw error('E_ENGINE_COMMIT','Commit callback must be a function');if(this.pendingShutdown||this.nativeSealed||this.state!=='running')return noop;this.commitCallbacks.add(callback);return()=>{this.commitCallbacks.delete(callback);};}
  /** React cleanup has finished; native objects may still await retirement. */
  onLogicalDispose(callback:()=>void):()=>void {if(this.logicalDisposeNotified){callback();return noop;}this.logicalDisposeCallbacks.add(callback);return()=>{this.logicalDisposeCallbacks.delete(callback);};}
  onReferencesPublished(callback:()=>void):()=>void {if(this.nativeSealed||this.pendingShutdown)return noop;this.publicationCallbacks.add(callback);return()=>{this.publicationCallbacks.delete(callback);};}
  onMaintenance(callback:()=>void):()=>void {if(this.nativeSealed||this.pendingShutdown)return noop;this.maintenanceCallbacks.add(callback);return()=>{this.maintenanceCallbacks.delete(callback);};}
  publishReferences():void {if(!this.publicationPending||this.nativeSealed)return;this.publicationPending=false;for(const callback of [...this.publicationCallbacks])try{callback();}catch(value){this.recordError(value);}}
  maintain():void {if(this.nativeSealed||this.pendingShutdown||this.state!=='running')return;for(const callback of [...this.maintenanceCallbacks])callback();}
  dispatchEvent(callback:()=>void):void {if(this.nativeSealed||this.pendingShutdown||this.state!=='running')return;this.requirePermission();rendererCall(()=>this.renderer.flushSyncFromReconciler(callback));}
  private notifyLogicalDispose():void {if(this.logicalDisposeNotified)return;this.logicalDisposeNotified=true;for(const callback of [...this.logicalDisposeCallbacks]){this.logicalDisposeCallbacks.delete(callback);try{callback();}catch(value){this.cleanExit=false;this.recordError(value);}}}
  private notifyShutdown():void {for(const callback of [...this.shutdownCallbacks]){this.shutdownCallbacks.delete(callback);try{callback();}catch(value){this.cleanExit=false;this.recordError(value);}}}
  enqueueNativeCallback(callback:()=>void):void {
    if(this.nativeSealed||this.state!=='running'||this.pendingShutdown)return;
    this.session.runNativeCallback(()=>{this.events.push(()=>{if(!this.nativeSealed&&this.state==='running'&&!this.pendingShutdown)callback();});});
  }
  dependencyRoots():Iterable<EngineRoot> {return new Set([...this.records].flatMap(record=>[...record.dependents].map(container=>container.root)).filter(root=>root!==this));}
  writeProperty(object:any,name:string,value:unknown):unknown {
    return this.mutation(()=>{
      const owner=owners.get(object)??this.session.owningAncestor(object);
      if(owner&&!this.session.validate(owner)){
        owner.root.orphanIsland(owner,'Native ownership changed during a callback/setter');
        throw error('E_ENGINE_STRUCTURE','Cannot write a transferred ownership island');
      }
      // The commit/pump owns the full graph audit. Recheck this target on every
      // write, including its ancestry, because a preceding setter may transfer it.
      if(owner){owner.root.auditRecord(owner);if(owner.orphaned)throw error('E_ENGINE_STRUCTURE','Cannot write a transferred ownership island');}
      return writeNativeProperty(this.godot,object,name,value,this.session.options.writeProperty).value;
    });
  }
  private requirePermission():void {if(this.nativeSealed)throw error('E_ENGINE_DISPOSED','Native epoch was sealed');if(!this.session.hasPermission())throw error('E_ENGINE_PHASE','React mutation requires a session safe point');}
  private mutation<T>(callback:()=>T):T {
    try{this.requirePermission();this.session.invalidateValidation();return callback();}catch(value){this.fault(value);throw value;}
  }
  private valid(record:Instance):boolean {return this.session.validate(record);}
  private static createRenderer():any {
    let priority=0;
    return ReconcilerFactory({
      rendererVersion:'0.3.0',rendererPackageName:'@godot-js/react/engine',supportsMutation:true,supportsPersistence:false,supportsHydration:false,isPrimaryRenderer:true,
      getRootHostContext:()=>emptyContext,getChildHostContext:()=>emptyContext,
      getPublicInstance:(record:Instance)=>{record.root.session.invalidateValidation();if(!record.root.valid(record))throw error('E_ENGINE_REF','Native instance is unavailable');record.published=true;if(record.status==='materialized')record.status='published';if(record.status==='published'&&!record.orphaned)record.root.publishedRecords.add(record);record.root.unpublishedRecords.delete(record);return record.native;},
      prepareForCommit:(container:Container)=>{const root=container.root;root.requirePermission();root.session.invalidateValidation();root.audit();root.committing=true;return null;},
      resetAfterCommit:(container:Container)=>{const root=container.root;root.committing=false;root.publicationPending=true;root.counters.commits++;for(const record of root.unpublishedRecords){root.counters.publicationRecordsVisited++;if(record.status==='materialized'){record.published=true;record.status='published';root.publishedRecords.add(record);}}root.unpublishedRecords.clear();root.session.markVisibilityDirty();root.session.refreshVisibility();for(const callback of [...root.commitCallbacks])callback();},
      preparePortalMount:noop,
      createInstance:(_type:string,props:NodeProps,container:Container)=>{
        const root=container.root;root.counters.prepared++;
        const scope=props.childScope??'react-managed';
        if(scope!=='react-managed'&&scope!=='native-owned-opaque')throw error('E_ENGINE_SCOPE','Unknown child scope');
        return {kind:'instance',root,props,scope,children:[],invalidated:false,attached:false,hidden:false,published:false,deletionReceipt:false,orphaned:false,wasInsideTree:false,nativeRetired:false,args:[],defaults:new Map(),values:new Map(),applied:new Map(),events:new Map(),dependents:new Set()};
      },
      appendInitialChild:(parent:Instance,child:Instance)=>{
        if(parent.scope==='native-owned-opaque')throw error('E_ENGINE_OPAQUE','Use a borrowed portal to insert React content into an opaque subtree');
        parent.children.push(child);child.parent=parent;
      },
      finalizeInitialChildren:()=>false,shouldSetTextContent:()=>false,
      createTextInstance:()=>{throw error('E_ENGINE_TEXT','Use a native text property');},
      appendChild:(parent:Instance,child:Instance)=>parent.root.mutation(()=>parent.root.append(parent,child)),
      appendChildToContainer:(parent:Container,child:Instance)=>parent.root.mutation(()=>parent.root.append(parent,child)),
      insertBefore:(parent:Instance,child:Instance,before:Instance)=>parent.root.mutation(()=>parent.root.append(parent,child,before)),
      insertInContainerBefore:(parent:Container,child:Instance,before:Instance)=>parent.root.mutation(()=>parent.root.append(parent,child,before)),
      removeChild:(parent:Instance,child:Instance)=>parent.root.mutation(()=>parent.root.remove(parent,child)),
      removeChildFromContainer:(parent:Container,child:Instance)=>parent.root.mutation(()=>parent.root.remove(parent,child)),
      commitUpdate:(record:Instance,_type:string,_old:NodeProps,next:NodeProps)=>record.root.mutation(()=>record.root.update(record,next)),
      commitTextUpdate:noop,commitMount:noop,resetTextContent:noop,
      clearContainer:(container:Container)=>{for(const child of [...container.children])container.root.mutation(()=>container.root.remove(container,child));return false;},
      // Pinned reconciler invokes this during passive deletion traversal. Never free here.
      detachDeletedInstance:(record:Instance)=>{record.deletionReceipt=true;record.root.session.requestPump();},
      hideInstance:(record:Instance)=>{record.hidden=true;record.root.session.markVisibilityDirty();},
      unhideInstance:(record:Instance)=>{record.hidden=false;record.root.session.markVisibilityDirty();},
      hideTextInstance:noop,unhideTextInstance:noop,
      scheduleTimeout:(callback:()=>void,delay:number)=>{const id=++rendererTimerSerial;rendererTimers.set(id,{at:Date.now()+Math.max(0,delay),callback});rendererIngressVersion++;return id;},
      cancelTimeout:(id:number)=>{if(rendererTimers.delete(id))rendererIngressVersion++;},noTimeout:-1,
      supportsMicrotasks:true,scheduleMicrotask:(callback:()=>void)=>{rendererMicrotasks.push(callback);rendererIngressVersion++;},
      setCurrentUpdatePriority:(value:number)=>priority=value,getCurrentUpdatePriority:()=>priority,resolveUpdatePriority:()=>priority||32,
      resolveEventType:()=>null,resolveEventTimeStamp:()=>-1.1,trackSchedulerEvent:noop,requestPostPaintCallback:noop,shouldAttemptEagerTransition:()=>false,
      maySuspendCommit:()=>false,maySuspendCommitOnUpdate:()=>false,maySuspendCommitInSyncRender:()=>false,preloadInstance:()=>true,startSuspendingCommit:noop,suspendInstance:noop,suspendOnActiveViewTransition:noop,waitForCommitToBeReady:()=>null,
      NotPendingTransition:null,HostTransitionContext:React.createContext(null),resetFormInstance:noop,supportsTestSelectors:false,supportsResources:false,supportsSingletons:false,
    } as any);
  }
  static flushPassiveEffects():boolean {return !!EngineRoot.sharedRenderer?.flushPassiveEffects();}
  private make(record:Instance):any {
    if(record.status==='retiring'||record.status==='freed')throw error('E_ENGINE_DISPOSED','Cannot reuse a retired host');
    if(record.native)return record.native;
    if(!this.committing)throw error('E_ENGINE_COMMIT','Native allocation requires commit');
    const props=record.props;let object:any;
    if('object'in props){
      if(props.ownership!=='adopt')throw error('E_ENGINE_OWNERSHIP','Existing objects require adopt');
      object=props.object;
      if(nativeCall(object,'get_parent'))throw error('E_ENGINE_OWNERSHIP','Adopted nodes must be detached');
    }else{
      if(typeof props.ctor!=='function')throw error('E_ENGINE_CONSTRUCTOR','Expected a native constructor');
      record.args=(props.args??[]).map(value=>captureValue(this.godot,value,this.typeName));
      object=new props.ctor(...props.args??[]);
    }
    if(!nativeAlive(this.godot,object)||!nativeCall(object,'is_class','Node'))throw error('E_ENGINE_NODE','EngineNode requires a native Node');
    if(owners.has(object)||mounts.has(object))throw error('E_ENGINE_OWNERSHIP','Node already belongs to a root');
    if(this.nativeRuntime&&this.nativeScope!==undefined)this.nativeRuntime.claim(this.nativeScope,object);
    record.native=object;record.identity=nativeIdentity(object);record.status='materialized';owners.set(object,record);this.records.add(record);this.liveRecords.add(record);this.unpublishedRecords.add(record);
    this.nativeRecords.set(record.identity,record);this.dirtyRecords.add(record);
    if('object'in props)this.counters.adopted++;else this.counters.created++;
    try{
      const integration=props.__engineIntegration&&engineNodeIntegration(props.__engineIntegration);
      const dispose=integration?.afterCreate?.(this,object);if(dispose)record.releaseIntegration=dispose;
      record.properties=propertyDescriptions(object,this.memberName);this.apply(record,props);
      integration?.apply?.(this,object,true);
      if(props.nativeInterface)record.releaseNativeInterface=require('./engine-native-interfaces').bindEngineNativeInterface(this,object,props.nativeInterface);
      if(record.scope==='react-managed'&&nativeChildren(object).length)throw error('E_ENGINE_STRUCTURE','Composite native children require native-owned-opaque scope');
      for(const child of record.children){nativeCall(object,'add_child',this.make(child));child.attached=true;}
      integration?.afterSubtree?.(this,object);
      return object;
    }catch(value){this.markRetiring(record);throw value;}
  }
  private property(record:Instance,key:string):PropertyDescription {
    let property=record.properties?.get(key);
    if(!property&&record.native){record.properties=propertyDescriptions(record.native,this.memberName);property=record.properties.get(key);}
    if(!property)throw error('E_ENGINE_PROPERTY',`Unknown native property ${key}`);
    if(property.usage&(1<<28))throw error('E_ENGINE_PROPERTY',`Read-only native property ${key}`);
    return property;
  }
  private apply(record:Instance,next:NodeProps):void {
    if(!record.native||record.orphaned)return;
    const wanted=new Map<string,unknown>();
    for(const [key,value]of Object.entries(next.native??{})){
      if(value===undefined)continue;
      const property=this.property(record,key);
      if(wanted.has(property.nativeName))throw error('E_ENGINE_PROPERTY',`Duplicate aliases for ${property.nativeName}`);
      wanted.set(property.nativeName,value);
    }
    for(const [name]of record.values)if(!wanted.has(name)){
      const baseline=record.defaults.get(name)!;
      this.writeProperty(record.native,name,baseline.value);
      if(name==='visible')this.session.updateHiddenBaseline(record.native,baseline);
      record.values.delete(name);record.applied.delete(name);record.defaults.delete(name);
    }
    for(const [name,value]of wanted){
      const captured=captureValue(this.godot,value,this.typeName);
      if(!record.defaults.has(name))record.defaults.set(name,name==='visible'?(this.session.hiddenBaseline(record.native)??captureValue(this.godot,nativeCall(record.native,'get',name),this.typeName)):captureValue(this.godot,nativeCall(record.native,'get',name),this.typeName));
      const actual=captureValue(this.godot,nativeCall(record.native,'get',name),this.typeName);
      // Declaration is reconciled at a host commit, never continuously each frame.
      const unchanged=sameValue(actual,captured)||(!!record.values.get(name)&&!!record.applied.get(name)&&sameValue(record.values.get(name)!,captured)&&sameValue(record.applied.get(name)!,actual));
      if(!(name==='visible'&&this.session.isHidden(record.native))&&!unchanged){
        const stored=this.writeProperty(record.native,name,value);
        record.applied.set(name,captureValue(this.godot,stored,this.typeName));
      }else record.applied.set(name,actual);
      record.values.set(name,captured);
    }
    const signals=signalDescriptions(record.native,this.memberName),events=new Map<string,unknown>();
    for(const [key,callback]of Object.entries(next.on??{})){
      if(callback===undefined)continue;
      const name=signals.get(key);if(!name)throw error('E_ENGINE_SIGNAL',`Unknown signal ${key}`);
      if(events.has(name))throw error('E_ENGINE_SIGNAL',`Duplicate aliases for ${name}`);
      if(typeof callback!=='function')throw error('E_ENGINE_SIGNAL',`Signal ${name} requires a function`);
      events.set(name,callback);
    }
    for(const [name,slot]of [...record.events])if(!events.has(name)){this.disconnectSlot(record,name,slot);record.events.delete(name);}
    for(const [name,callback]of events){
      const current=record.events.get(name);if(current){current.callback=callback as (...args:any[])=>void;continue;}
      const slot:EventSlot={callback:callback as (...args:any[])=>void,callable:undefined,active:true};
      slot.callable=this.godot.Callable.create((...args:any[])=>this.session.runNativeCallback(()=>{
        if(!slot.active||this.state!=='running'||!this.valid(record))return;
        const values=args.map(value=>captureValue(this.godot,value,this.typeName).value);
        this.events.push(()=>{if(slot.active&&this.state==='running'&&this.valid(record))try{slot.callback(...values);}catch(value){this.recordError(value);}});
      }));
      if(nativeCall(record.native,'connect',name,slot.callable)!==0)throw error('E_ENGINE_SIGNAL',`Cannot connect ${name}`);
      record.events.set(name,slot);this.counters.connections++;
    }
    this.session.markVisibilityDirty();
  }
  private update(record:Instance,next:NodeProps):void {
    if(record.orphaned||record.status==='retiring')return;
    if(('ctor'in next)!==('ctor'in record.props)||('ctor'in next&&'ctor'in record.props&&next.ctor!==record.props.ctor)||('object'in next&&'object'in record.props&&next.object!==record.props.object))throw error('E_ENGINE_CONSTRUCTOR','Change key when changing the constructor/object');
    if((next.childScope??'react-managed')!==record.scope)throw error('E_ENGINE_SCOPE','Change key when changing child scope');
    if(next.nativeInterface)nativeInterfaceSchema(next.nativeInterface);
    if(next.nativeInterface!==record.props.nativeInterface)throw error('E_ENGINE_INTERFACE','Change key when changing the native interface token');
    if(!!next.__engineIntegration!==!!record.props.__engineIntegration)throw error('E_ENGINE_INTEGRATION','Change key when adding or removing a renderer integration');
    const integration=next.__engineIntegration&&engineNodeIntegration(next.__engineIntegration);
    const args='args'in next?next.args??[]:[];
    if(args.length!==record.args.length||args.some((value,index)=>!sameValue(record.args[index],captureValue(this.godot,value,this.typeName))))throw error('E_ENGINE_ARGUMENTS','Change key when changing constructor args');
    this.auditRecord(record);
    if(record.orphaned||!this.valid(record)){this.orphanIsland(record,'Native identity or parent changed');return;}
    this.apply(record,next);integration?.apply?.(this,record.native,false);record.props=next;
  }
  /** A native release batch validates a snapshot. Later commits must not add
   * children anywhere below that retiring frontier, including existing portals. */
  private assertMountAccepting(target:any):void {
    const visited=new Set<any>();
    for(let node=target;node;node=nativeCall(node,'get_parent')){
      if(visited.has(node))throw error('E_ENGINE_CYCLE','Cyclic native ancestry');
      visited.add(node);
      if(!nativeAlive(this.godot,node))throw error('E_ENGINE_PORTAL','Native mount ancestry has been released');
      const owner=owners.get(node),root=owner?.root;
      if(nativeCall(node,'is_queued_for_deletion')||owner&&(owner.orphaned||owner.invalidated||owner.status==='retiring'||owner.status==='release-requested'||owner.status==='freed'||root!.nativeSealed||root!.pendingShutdown||root!.state!=='running'))
        throw error('E_ENGINE_PORTAL','Native mount ancestry is closing or retiring');
    }
  }
  private append(parent:Parent,child:Instance,before?:Instance):void {
    if(parent.kind==='instance'&&parent.scope==='native-owned-opaque')throw error('E_ENGINE_OPAQUE','React children require a borrowed portal');
    if(parent.kind==='instance'&&parent.native&&!this.valid(parent)){this.orphanIsland(parent,'Native parent changed');return;}
    if(parent.kind==='instance'&&parent.native){this.auditRecord(parent);if(parent.orphaned)return;}
    const target=parent.kind==='container'?parent.native:this.make(parent);
    if(parent.kind==='container'&&!alive(this.godot,target,parent.identity))throw error('E_ENGINE_CONTAINER','Native mount has been released');
    this.assertMountAccepting(target);
    if(child.native&&!this.valid(child)){this.orphanIsland(child,'Native child changed');return;}
    const object=this.make(child);
    if(child.parent&&child.parent!==parent)child.parent.children=child.parent.children.filter(item=>item!==child);
    parent.children=parent.children.filter(item=>item!==child);
    const at=before?parent.children.indexOf(before):-1;
    parent.children.splice(at<0?parent.children.length:at,0,child);child.parent=parent;
    const previous=nativeCall(object,'get_parent');
    if(previous&&previous!==target)nativeCall(previous,'remove_child',object);
    if(previous!==target){
      // Constructors, property setters and remove_child callbacks can close a
      // different root after the first check. Revalidate at the native write.
      this.assertMountAccepting(target);nativeCall(target,'add_child',object);
    }
    child.attached=true;child.wasInsideTree=!!nativeCall(object,'is_inside_tree');
    if(before?.native&&nativeAlive(this.godot,before.native)){
      const oldIndex=Number(nativeCall(object,'get_index')),nextIndex=Number(nativeCall(before.native,'get_index'));
      nativeCall(target,'move_child',object,nextIndex-(oldIndex<nextIndex?1:0));
    }else nativeCall(target,'move_child',object,-1);
    this.session.invalidateValidation();
  }
  private disconnectSlot(record:Instance,name:string,slot:EventSlot):void {
    slot.active=false;
    if(record.native&&record.identity&&alive(this.godot,record.native,record.identity)&&nativeCall(record.native,'is_connected',name,slot.callable))nativeCall(record.native,'disconnect',name,slot.callable);
    this.counters.disconnects++;
  }
  private disconnect(record:Instance):void {for(const [name,slot]of record.events)this.disconnectSlot(record,name,slot);record.events.clear();}
  private releaseDisposer(record:Instance,field:'releaseNativeInterface'|'releaseIntegration'):void {const dispose=record[field];record[field]=undefined;if(dispose)try{dispose();}catch(value){this.cleanExit=false;this.recordError(value);}}
  private releaseInterface(record:Instance):void {this.releaseDisposer(record,'releaseNativeInterface');}
  private releaseIntegration(record:Instance):void {this.releaseDisposer(record,'releaseIntegration');}
  private markRetiring(record:Instance):void {
    if(record.status==='freed'||record.status==='release-requested')return;
    if(record.status)record.status='retiring';this.publishedRecords.delete(record);this.unpublishedRecords.delete(record);this.releaseInterface(record);
    if(!(this.nativeRuntime?.observationAbi===1&&this.nativeRuntime.requestReleaseBatch)&&record.native&&record.identity&&alive(this.godot,record.native,record.identity))record.wasInsideTree=record.wasInsideTree||!!nativeCall(record.native,'is_inside_tree');
    this.disconnect(record);
    for(const child of record.children)this.markRetiring(child);
    // Children enter first even when React retires a subtree in several steps.
    if(record.status==='retiring')this.retiringRecords.add(record);
  }
  private remove(parent:Parent,child:Instance):void {
    if(parent.kind==='instance')this.auditRecord(parent);
    this.auditRecord(child);
    parent.children=parent.children.filter(item=>item!==child);
    this.markRetiring(child);
    if(child.native&&!child.orphaned&&child.identity&&alive(this.godot,child.native,child.identity)){
      child.wasInsideTree=child.wasInsideTree||!!nativeCall(child.native,'is_inside_tree');
      this.detachRetiring(child);
    }
    this.session.invalidateValidation();this.session.markVisibilityDirty();
  }
  private detachRetiring(record:Instance):void {
    this.session.invalidateValidation();this.auditRecord(record);
    if(record.orphaned)return;
    const parent=nativeCall(record.native,'get_parent');
    if(parent&&(!record.attached||parent!==record.parent?.native)){
      this.orphanIsland(record,'Retiring node acquired a foreign parent');return;
    }
    // remove_child emits native callbacks. A callback may transfer this node,
    // replace its identity or free it; inspect the returned state before any
    // later destruction instead of detaching it from a newly acquired owner.
    record.attached=false;
    if(parent)nativeCall(parent,'remove_child',record.native);
    this.session.invalidateValidation();this.auditRecord(record);
  }
  private auditRecord(record:Instance):void {
    if(!record.native||record.orphaned||record.status==='freed'||record.status==='release-requested')return;
    if(!this.valid(record)){this.orphanIsland(record,'Native identity or parent changed');return;}
    if(record.scope==='react-managed'){
      const expected=record.children.filter(child=>child.attached&&!child.orphaned&&child.native).map(child=>child.native);
      const actual=nativeChildren(record.native);
      if(actual.length!==expected.length||actual.some((object,index)=>object!==expected[index]))this.orphanIsland(record,'Unregistered public child or native order change');
    }
  }
  private auditContainers():void {
    if(alive(this.godot,this.container.native,this.container.identity)){
      const enclosing=this.session.owningAncestor(this.container.native);
      if(enclosing&&enclosing.root!==this){
        enclosing.root.orphanIsland(enclosing,'An unregistered root mount entered this ownership island');
        for(const child of this.container.children)this.orphanIsland(child,'Borrowed root mount was moved beneath an owned subtree');
        this.fault(error('E_ENGINE_NESTED_ROOT','Borrowed root mount was moved without registration'));
      }
    }
    for(const container of this.portals.values())if(container.owner&&!container.owner.orphaned&&alive(this.godot,container.native,container.identity)){
      if(this.session.owningAncestor(container.native)!==container.owner){
        for(const child of container.children)this.orphanIsland(child,'Registered portal mount left its opaque owner');
        this.fault(error('E_ENGINE_PORTAL','Registered portal mount changed native ownership'));
      }
    }
  }
  audit():void {
    if(this.nativeSealed)return;
    const observed=this.nativeRuntime?.observationAbi===1&&this.nativeScope!==undefined;
    if(this.state==='disposed'&&!observed)return;
    let full=!this.nativeRuntime||this.nativeRuntime.observationAbi!==1||this.nativeScope===undefined||!this.observationReady;
    let containers=full;
    if(this.nativeRuntime?.observationAbi===1&&this.nativeScope!==undefined){
      const batch=this.nativeRuntime.takeChanges(this.nativeScope);this.counters.observationBatches++;this.counters.observationChanges+=batch.changes.length;
      if(batch.sealed||batch.wrongThread){this.cleanExit=false;this.recordError(error('E_ENGINE_OBSERVATION',batch.wrongThread?'A watched native structure changed on another thread':'Native observation was sealed'));this.sealClose();return;}
      if(batch.mutationInProgress){this.session.requestPump();return;}
      if(batch.revision!==this.observationRevision)this.session.invalidateValidation();
      this.observationRevision=batch.revision;full=full||batch.overflow;
      this.retirementAuditRequired||=batch.overflow&&this.pendingReleaseRecords.size>0;
      for(const change of batch.changes){
        const record=this.nativeRecords.get(change.objectId),parent=this.nativeRecords.get(change.parentId);
        if(change.kind==='native-retired'&&record?.status==='release-requested'){this.forgetRecord(record,true);continue;}
        if(record)this.dirtyRecords.add(record);if(parent)this.dirtyRecords.add(parent);
        // A watched external ancestor or borrowed mount moved. Inspect the
        // container ancestry without turning that into a whole-island scan.
        if(!record||change.objectId===this.container.identity)containers=true;
        if(change.kind==='native-retired'&&change.objectId===this.container.identity)this.requestShutdown();
      }
      this.observationReady=true;
    }
    // Logical disposal keeps only the native retirement ledger alive. Observer
    // tombstones remain authoritative until every queued object is really gone.
    if(this.state==='disposed'){this.dirtyRecords.clear();return;}
    if(full){
      this.counters.fullAudits++;this.auditContainers();
      this.refreshContainerWatches();
      for(const record of this.records){this.counters.auditRecordsVisited++;this.auditRecord(record);}
      this.dirtyRecords.clear();return;
    }
    if(containers){
      this.auditContainers();
      this.refreshContainerWatches();
    }
    for(const record of this.dirtyRecords){this.counters.auditRecordsVisited++;this.auditRecord(record);}
    this.dirtyRecords.clear();
  }
  private refreshContainerWatches():void {
    if(!this.nativeRuntime||this.nativeScope===undefined)return;
    if(alive(this.godot,this.container.native,this.container.identity))this.nativeRuntime.watch(this.nativeScope,this.container.native);
    for(const container of this.portals.values())if(alive(this.godot,container.native,container.identity))this.nativeRuntime.watch(this.nativeScope,container.native);
  }
  private orphanIsland(record:Instance,reason:string):void {
    if(record.orphaned)return;
    let island=record;
    while(island.parent?.kind==='instance')island=island.parent;
    // React removes retiring children from the live child list before native
    // release. They still belong to the same ownership island; omitting them
    // would retry a failed free and could starve the browser with microtasks.
    const retiredChildren=new Map<Instance,Instance[]>(),visited=new Set<Instance>();
    for(const item of this.records)if(item.parent?.kind==='instance'){
      const children=retiredChildren.get(item.parent)??[];children.push(item);retiredChildren.set(item.parent,children);
    }
    const mark=(item:Instance)=>{
      if(visited.has(item))return;visited.add(item);
      if(!item.orphaned){
        item.orphaned=true;item.invalidated=true;this.counters.invalidations++;this.counters.orphaned++;this.orphanedRecords.add(item);this.liveRecords.delete(item);this.publishedRecords.delete(item);
        // Relinquishing revokes JS finalization rights without freeing a Node
        // which an external native owner has taken. The native registry keeps
        // this quarantine until actual retirement/world teardown.
        if(this.nativeRuntime&&this.nativeScope!==undefined&&item.native&&item.identity&&alive(this.godot,item.native,item.identity))try{this.nativeRuntime.relinquish(this.nativeScope,item.native);}catch(value){this.recordError(value);}
        this.releaseInterface(item);this.releaseIntegration(item);this.disconnect(item);
      }
      if(item.native&&owners.get(item.native)===item)owners.delete(item.native);
      for(const child of item.children)mark(child);
      for(const child of retiredChildren.get(item)??[])mark(child);
      for(const container of item.dependents)for(const child of container.children)container.root.orphanIsland(child,'Opaque owner was transferred externally');
    };
    mark(island);this.cleanExit=false;
    this.fault(error('E_ENGINE_STRUCTURE',`${reason}; retained ownership island ${island.identity??'unmaterialized'}`));
  }
  closeDependentPortals():void {
    for(const record of new Set([...this.retiringRecords,...this.orphanedRecords])){this.counters.portalRecordsVisited++;for(const container of record.dependents){
      if(container.children.some(child=>child.status!=='retiring'&&child.status!=='release-requested'&&child.status!=='freed'))container.root.requestShutdown();
    }}
  }
  private descendantsSettled(record:Instance):boolean {
    for(const child of record.children){
      if(child.status&&child.status!=='freed'&&child.status!=='release-requested'&&!child.orphaned)return false;
    }
    return this.dependentPortalsSettled(record);
  }
  private dependentPortalsSettled(record:Instance):boolean {
    for(const container of record.dependents)for(const child of container.children){
      if(child.nativeRetired||!child.native)continue;
      // A retired JS record or invalid wrapper alone cannot authorize its
      // opaque native owner's cascading destruction.
      const lookup=this.godot.instance_from_id??this.godot.instanceFromId;
      if(!child.identity||typeof lookup!=='function'||nativeReleaseState(this.godot,child.native,child.identity)!=='released')return false;
    }
    return true;
  }
  private releaseRetirementFrontiers():void {
    const native=this.nativeRuntime!;
    for(const record of [...this.retiringRecords])if(record.orphaned)this.forgetRecord(record,false);
    const frontiers=[...this.retiringRecords].filter(record=>!record.attached||record.parent?.kind!=='instance'||record.parent.status!=='retiring');
    for(const frontier of frontiers){
      const records:Instance[]=[],descriptors:EngineNativeReleaseDescriptor[]=[],stack=[frontier],seen=new Set<Instance>();let ready=true;
      while(stack.length){
        const record=stack.pop()!;if(seen.has(record))continue;seen.add(record);this.counters.retirementRecordsVisited++;
        if(record.orphaned||record.status!=='retiring'||record.published&&!record.deletionReceipt||!record.native||!record.identity||!this.dependentPortalsSettled(record)){ready=false;break;}
        const children=record.children.filter(child=>child.attached&&child.parent===record&&!!child.native&&!child.orphaned&&child.status!=='freed');
        if(children.some(child=>child.status!=='retiring')){ready=false;break;}
        records.push(record);descriptors.push({node:record.native,parent:record.attached?record.parent?.native??null:null,children:children.map(child=>child.native),opaque:record.scope==='native-owned-opaque'});for(const child of children)stack.push(child);
      }
      if(!ready)continue;
      try{
        for(const record of records)this.releaseIntegration(record);
        if(native.requestReleaseBatch!(this.nativeScope,descriptors,[frontier.native])!==true)throw error('E_ENGINE_RELEASE','Native retirement batch was rejected');
        this.counters.batchReleaseRequests++;this.counters.releaseFrontiers++;
        for(const record of records){record.status='release-requested';record.attached=false;this.retiringRecords.delete(record);this.pendingReleaseRecords.add(record);this.liveRecords.delete(record);this.counters.releaseRequested++;record.defaults.clear();record.values.clear();record.applied.clear();}
      }catch(value){this.recordError(value);this.orphanIsland(frontier,'Native retirement batch failed; session teardown is required');}
    }
    this.reapReleased();
  }
  releaseRetired():void {
    if(this.nativeSealed)return;
    if(!this.session.releaseAllowed())return;
    if(this.nativeRuntime?.observationAbi===1&&this.nativeRuntime.requestReleaseBatch&&this.nativeScope!==undefined){this.releaseRetirementFrontiers();return;}
    const list=[...this.retiringRecords];
    for(const record of list){
      this.counters.retirementRecordsVisited++;
      if(record.status!=='retiring')continue;
      if(record.published&&!record.deletionReceipt)continue;
      if(!this.descendantsSettled(record))continue;
      if(record.orphaned){this.forgetRecord(record,false);continue;}
      if(!record.native||!record.identity){this.forgetRecord(record,false);continue;}
      try{
        this.releaseIntegration(record);
        this.detachRetiring(record);
        if(record.orphaned){this.forgetRecord(record,false);continue;}
        if(this.nativeRuntime&&this.nativeScope!==undefined)this.nativeRuntime.requestRelease(this.nativeScope,record.native);
        nativeCall(record.native,record.wasInsideTree?'queue_free':'free');
        if(!record.wasInsideTree&&alive(this.godot,record.native,record.identity))throw error('E_ENGINE_RELEASE','Native free returned without confirming destruction');
        this.counters.releaseRequested++;record.status='release-requested';this.retiringRecords.delete(record);this.pendingReleaseRecords.add(record);this.liveRecords.delete(record);
        record.defaults.clear();record.values.clear();record.applied.clear();
      }catch(value){
        this.recordError(value);
        // Native mutation is not transactional. Never retry an uncertain free
        // or release an ancestor that may still own a partially changed island.
        this.orphanIsland(record,'Native release failed; session teardown is required');
      }
    }
    this.reapReleased();
  }
  reapReleased():void {
    if(this.nativeSealed)return;
    if(!this.pendingReleaseRecords.size){this.retirementAuditRequired=false;this.refreshCloseResult();return;}
    if(this.pendingReleaseRecords.size&&this.nativeRuntime?.observationAbi===1&&this.nativeScope!==undefined){
      this.audit();if(this.nativeSealed)return;
      if(!this.retirementAuditRequired){this.refreshCloseResult();return;}
      this.retirementAuditRequired=false;
    }
    for(const record of [...this.pendingReleaseRecords]){this.counters.releaseRecordsVisited++;if(record.native&&record.identity&&nativeReleaseState(this.godot,record.native,record.identity)==='released')this.forgetRecord(record,true);}
    this.refreshCloseResult();
  }
  hasRetirements():boolean {return this.retiringRecords.size>0;}
  private forgetRecord(record:Instance,freed:boolean):void {
    if(record.status==='freed')return;
    record.status='freed';if(freed)this.counters.freed++;
    record.nativeRetired||=freed;
    this.releaseInterface(record);this.releaseIntegration(record);this.liveRecords.delete(record);this.publishedRecords.delete(record);this.unpublishedRecords.delete(record);this.retiringRecords.delete(record);this.pendingReleaseRecords.delete(record);this.orphanedRecords.delete(record);
    if(record.identity)this.nativeRecords.delete(record.identity);this.dirtyRecords.delete(record);
    if(record.native&&owners.get(record.native)===record)owners.delete(record.native);
    record.defaults.clear();record.values.clear();record.applied.clear();this.records.delete(record);
    for(const container of record.dependents){container.owner=undefined;}
    record.dependents.clear();
  }
  /** Enqueue a render. flush()/pump() or the engine's next safe point performs it. */
  render(element:React.ReactNode):void {
    if(this.options.lifetime?.cancelled||this.state!=='running'||this.pendingShutdown)throw error('E_ENGINE_DISPOSED','Root is closed');
    this.pendingRender={element};this.session.requestPump();
  }
  flush():void {this.session.pump();}
  pump():void {this.session.pump();}
  hasPending():boolean {return !!this.pendingRender||(!this.shutdownStarted&&this.pendingShutdown);}
  hasEvents():boolean {return !!this.events.length;}
  deliverEvent():void {this.events.shift()?.();}
  performPending():boolean {
    if(this.state==='disposed')return false;
    if(this.pendingShutdown&&!this.shutdownStarted){
      this.shutdownStarted=true;this.state='disposing';this.pendingRender=undefined;
      try{rendererCall(()=>this.renderer.flushSyncFromReconciler(()=>this.renderer.updateContainerSync(null,this.fiber,null,null)));}
      catch(value){this.cleanExit=false;this.recordError(value);}
      return true;
    }
    if(!this.pendingRender||this.state!=='running')return false;
    const pending=this.pendingRender;this.pendingRender=undefined;
    try{rendererCall(()=>this.renderer.flushSyncFromReconciler(()=>this.renderer.updateContainerSync(React.createElement(Context.Provider,{value:this},pending.element),this.fiber,null,null)));}
    catch(value){this.fault(value);}
    return true;
  }
  subscribeFrame(phase:'process'|'physics',callback:(delta:number)=>void):()=>void {
    if(this.nativeSealed||this.state!=='running')throw error('E_ENGINE_DISPOSED','Cannot subscribe to a closed root');
    this.frames[phase].add(callback);return()=>{this.frames[phase].delete(callback);};
  }
  private frame(phase:'process'|'physics',delta:number,prepared=false):void {
    if(this.options.lifetime?.cancelled||this.nativeSealed||this.state!=='running')return;
    if(phase==='process'&&!prepared)this.session.pump();
    if(this.state!=='running')return;
    let invoked=false;
    const run=()=>{for(const callback of [...this.frames[phase]])if(this.state==='running'&&!this.pendingShutdown&&this.frames[phase].has(callback)){invoked=true;try{callback(delta);}catch(value){this.recordError(value);}}};
    if(phase==='physics')this.session.runPhysics(run);else run();
    if(invoked)this.session.noteExternalWork();
  }
  process(delta:number):void {this.frame('process',delta);}
  physics(delta:number):void {this.frame('physics',delta);}
  private automaticFrame(phase:'process'|'physics',delta:number,supplied?:EngineFrameToken):void {
    if(this.options.lifetime?.cancelled||this.nativeSealed||this.state!=='running')return;
    let token=supplied;
    if(!token){
      try{
        const engine=this.godot.Engine??this.godot.engine;
        const counter=Number(nativeCall(engine,phase==='process'?'get_process_frames':'get_physics_frames'));
        if(Number.isSafeInteger(counter)&&counter>=0)token={epoch:this.options.runtimeHost?.sessionId??this.session.frameEpoch,counter};
      }catch{/* Older/injected hosts retain explicit manual pumping semantics. */}
    }
    if(!token){this.frame(phase,delta);return;}
    if(!Number.isSafeInteger(token.counter)||token.counter<0||!['number','string'].includes(typeof token.epoch))throw error('E_ENGINE_FRAME','Invalid native frame token');
    const previous=this.automaticFrames.get(phase),dispatch=!previous||previous.epoch!==token.epoch||previous.counter!==token.counter;
    if(phase==='process'){
      this.session.prepareAutomaticFrame(phase,token,dispatch&&this.frames[phase].size>0);
      // Shared idle audits are reusable, callback-side raw native writes are not.
      if(dispatch&&this.frames[phase].size)this.session.runSafe(()=>{this.session.invalidateValidation();this.audit();});
    }
    if(!dispatch)return;
    this.automaticFrames.set(phase,{...token});
    this.frame(phase,delta,true);
  }
  /** Native automatic driver; manual process()/physics() remain uncoalesced. */
  processFrame(delta:number,token?:EngineFrameToken):void {this.automaticFrame('process',delta,token);}
  physicsFrame(delta:number,token?:EngineFrameToken):void {this.automaticFrame('physics',delta,token);}
  portal(element:React.ReactNode,target:object,key:React.Key='portal'):React.ReactPortal {
    if(this.nativeSealed||this.state!=='running'||!nativeAlive(this.godot,target)||!nativeCall(target,'is_class','Node'))throw error('E_ENGINE_PORTAL','Expected a live native mount');
    this.assertMountAccepting(target);
    const reserved=mounts.get(target);if(reserved&&reserved.root!==this)throw error('E_ENGINE_OWNERSHIP','Portal mount belongs to another root');
    if(owners.has(target))throw error('E_ENGINE_OWNERSHIP','Use a borrowed child mount, not an owned node');
    let container=this.portals.get(target);
    if(!container){
      const owner=this.session.owningAncestor(target);
      if(owner&&owner.scope!=='native-owned-opaque')throw error('E_ENGINE_PORTAL','Borrowed mount beneath an owned node requires opaque child scope');
      if(owner&&owner.root.session!==this.session)throw error('E_ENGINE_SESSION','Portal and owner must share a session');
      container={kind:'container',root:this,native:target,identity:nativeIdentity(target),children:[],owner};
      // Native ancestry is acyclic; owned nodes cannot be reused as mounts/children.
      if(owner)this.session.registerPortalDependency(owner,container);
      this.portals.set(target,container);mounts.set(target,container);
      if(this.nativeRuntime&&this.nativeScope!==undefined)this.nativeRuntime.watch(this.nativeScope,target);
    }
    return this.renderer.createPortal(element,container,null,key);
  }
  unmount():void {if(this.state==='running')this.render(null);}
  requestShutdown():void {if(!this.nativeSealed&&this.state!=='disposed'){this.pendingShutdown=true;this.pendingRender=undefined;this.notifyShutdown();this.session.requestPump();}}
  shutdown():void {if(this.nativeSealed)return;this.requestShutdown();this.session.pump();}
  /** Idempotent completion waits for native releases, independently of stats. */
  close():Promise<EngineCloseResult> {
    if(!this.closePromise)this.closePromise=new Promise(resolve=>{this.resolveClose=resolve;});
    if(this.closeResult)this.resolveClose?.(this.closeResult);
    else {this.requestShutdown();this.session.drainClose();this.refreshCloseResult();}
    return this.closePromise;
  }
  getCloseProgress():EngineCloseProgress {
    if(!this.nativeSealed)this.reapReleased();
    return {status:this.closeResult?.status??(this.pendingShutdown||this.shutdownStarted?'pending':'open'),logicalDisposed:this.state==='disposed',pendingReleases:this.pendingReleaseRecords.size};
  }
  /** Called before/at native epoch sealing; never enters a native object. */
  sealClose():EngineCloseResult {
    this.nativeSealed=true;
    this.notifyShutdown();
    this.notifyLogicalDispose();
    this.nativeScope=undefined;
    if(this.closeResult){this.session.forgetSealed(this);return this.closeResult;}
    this.pendingShutdown=true;this.pendingRender=undefined;
    this.frames.process.clear();this.frames.physics.clear();this.events.length=0;
    this.commitCallbacks.clear();
    this.publicationCallbacks.clear();this.maintenanceCallbacks.clear();
    const pendingReleases=this.pendingReleaseRecords.size;
    this.closeResult=Object.freeze({status:this.cleanExit?'unconfirmed':'failed',pendingReleases});
    this.resolveClose?.(this.closeResult);this.session.forgetSealed(this);
    return this.closeResult;
  }
  /** Session-owned release ledger survives logical root disposal. */
  refreshCloseResult():void {
    if(this.closeResult||this.nativeSealed||this.state!=='disposed')return;
    const pendingReleases=this.pendingReleaseRecords.size;
    if(pendingReleases)return;
    let nativeStatus:EngineCloseResult['status']='complete';
    if(this.nativeRuntime&&this.nativeScope!==undefined){
      try{
        const state=this.nativeRuntime.closeScope(this.nativeScope);
        if(state.pending>0)nativeStatus=state.quarantined>0?'failed':'unconfirmed';
        else this.nativeScope=undefined;
      }catch(value){this.cleanExit=false;this.recordError(value);nativeStatus='unconfirmed';}
    }
    this.closeResult=Object.freeze({status:this.cleanExit?nativeStatus:'failed',pendingReleases:0});
    if(this.closeResult.status==='complete'){
      const detach=this.detachEntryCleanup;this.detachEntryCleanup=undefined;detach?.();
    }
    this.resolveClose?.(this.closeResult);this.session.completeRelease(this);
  }
  finishShutdown():void {
    if(!this.shutdownStarted||this.state==='disposed')return;
    for(const record of [...this.unpublishedRecords])if(record.status==='materialized'&&!record.published)this.markRetiring(record);
    if(this.records.size!==this.pendingReleaseRecords.size)return;
    for(const unsubscribe of this.automatic.splice(0))try{unsubscribe();}catch(value){this.cleanExit=false;this.recordError(value);}
    this.frames.process.clear();this.frames.physics.clear();this.events.length=0;
    this.commitCallbacks.clear();
    this.publicationCallbacks.clear();this.maintenanceCallbacks.clear();
    if(mounts.get(this.container.native)===this.container)mounts.delete(this.container.native);
    for(const [target,container]of this.portals){if(mounts.get(target)===container)mounts.delete(target);container.owner?.dependents.delete(container);}
    this.portals.clear();this.notifyLogicalDispose();this.state='disposed';this.session.forget(this);this.refreshCloseResult();
  }
  private installAutomaticProcessing():void {
    if(!nativeCall(this.container.native,'is_inside_tree'))throw error('E_ENGINE_AUTOPROCESS','Mount must be in SceneTree, or use autoProcess:false');
    const tree=nativeCall(this.container.native,'get_tree');
    for(const [signal,callback]of [['process_frame',()=>this.processFrame(Number(nativeCall(this.container.native,'get_process_delta_time')))],['physics_frame',()=>this.physicsFrame(Number(nativeCall(this.container.native,'get_physics_process_delta_time')))]] as const){
      const callable=this.godot.Callable.create(()=>this.session.runNativeCallback(()=>{
        if(this.nativeSealed||this.pendingShutdown||this.state!=='running')return;
        if(!alive(this.godot,this.container.native,this.container.identity)){this.requestShutdown();return;}
        callback();
      },false));
      if(nativeCall(tree,'connect',signal,callable)!==0)throw error('E_ENGINE_AUTOPROCESS',`Cannot connect ${signal}`);
      this.automatic.push(()=>{if(nativeAlive(this.godot,tree)&&nativeCall(tree,'is_connected',signal,callable))nativeCall(tree,'disconnect',signal,callable);});
    }
  }
}
export function createRoot(containerNativeNode:object,options:EngineRootOptions={}):EngineRoot {return new EngineRoot(containerNativeNode,options);}
