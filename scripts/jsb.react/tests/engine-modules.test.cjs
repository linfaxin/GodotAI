const test=require('node:test');
const assert=require('node:assert/strict');
const pkg=require('../package.json');
const {ENGINE_SDK_MODULES,engineModuleDeclaration}=require('../engine-modules.cjs');
test('every public SDK subpath has an explicit runtime and declaration contract',()=>{
 for(const name of Object.keys(pkg.exports)){
  const specifier='@godot-js/react'+(name==='.'?'':name.slice(1));
  assert(ENGINE_SDK_MODULES[specifier],specifier);
  assert.equal(engineModuleDeclaration(specifier,'react'),ENGINE_SDK_MODULES[specifier].declaration);
 }
 assert.equal(engineModuleDeclaration('@godot-js/react','react'),'/engine-sdk/engine.d.ts');
 assert.equal(engineModuleDeclaration('unknown-module','react'),undefined);
});

test('the packaged game API loads through the public CJS subpath',()=>{
 const game=require('@godot-js/react/game');
 assert.equal(engineModuleDeclaration('@godot-js/react/game','react'),'/engine-sdk/game.d.ts');
 assert.deepEqual(Object.keys(game).sort(),['Rect','Text','createGameStore','renderGame']);
 assert.throws(()=>require('@godot-js/react/internal/game-runtime.js'),{code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});
});
