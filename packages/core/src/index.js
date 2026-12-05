import { DownloadLedger } from './ledger/database.js';
import { PreflightInspector } from './ledger/preflight.js';
import { RpcServer } from './server/rpc-server.js';

console.log('====================================================');
console.log('       MDM (Modern Download Manager) Core v1.0      ');
console.log('  Dynamic Accelerator • Torrent Engine • Ledger     ');
console.log('====================================================');

const ledger = new DownloadLedger();
const preflight = new PreflightInspector(ledger);
const server = new RpcServer({ ledger, preflight, port: 8765 });

server.start();

console.log('Ready. Open http://127.0.0.1:8765 in your browser.');
