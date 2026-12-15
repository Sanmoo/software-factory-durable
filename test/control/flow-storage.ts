// How the flow tests of Control open its storage. They prove no power cut, so they ask for `process-loss`: the same WAL and the same
// commits, without the fsync per commit that was most of their durable work. A test whose subject is the storage itself (its format, a
// migration, a crash, what the installed factory asks for) imports from src/ and keeps the default.
import { openStore as openDurableStore } from '../../src/control/durable/store.js';
import { openControl as openDurableControl } from '../../src/control/index.js';

export const openControl: typeof openDurableControl = input => openDurableControl({ durability: 'process-loss', ...input });

export const openStore: typeof openDurableStore = (storagePath, options) => openDurableStore(storagePath, { durability: 'process-loss', ...options });
