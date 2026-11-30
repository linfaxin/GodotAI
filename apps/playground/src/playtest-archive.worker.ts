import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { servePlaytestArchive } from '@godot-js/engine/playtest/archive-worker';

servePlaytestArchive(self as unknown as Parameters<typeof servePlaytestArchive>[0], new URL('./playtest-sqlite.wasm', self.location.href).href, sqlite3InitModule);
