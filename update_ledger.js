import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const dbPath = path.join(process.env.APPDATA, 'mdm', 'ledger.db');
const db = new DatabaseSync(dbPath);
db.exec(`UPDATE downloads SET status = 'completed', completed_at = ${Date.now()} WHERE status = 'in_progress';`);
console.log('Successfully updated status to completed');
