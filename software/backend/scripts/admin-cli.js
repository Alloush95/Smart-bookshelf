import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import {
  AdminAccountError, deactivateAdmin, normalizeAdminEmail, provisionAdmin, resetAdminPassword,
} from '../src/services/admin-accounts.js';
import { PasswordError } from '../src/services/password-security.js';

const commands = new Set(['create', 'reset-password', 'deactivate']);
const errors = {
  ADMIN_EMAIL_INVALID: 'Enter a supported administrator email address.',
  ADMIN_EMAIL_REQUIRES_REVIEW: 'Existing email records need an operator review before this account can be changed.',
  ADMIN_ALREADY_EXISTS: 'An administrator already exists for that email.',
  ADMIN_NOT_FOUND: 'Administrator not found.',
  ADMIN_IDENTITY_CHANGED: 'Administrator identity changed. Retry after reviewing the account.',
  ADMIN_LAST_ACTIVE: 'The last active administrator cannot be deactivated.',
  ADMIN_SESSION_CLOCK_CONFLICT: 'A session was issued after the current database time. Review the clock and session data before retrying.',
  PASSWORD_POLICY: 'Use 15–128 Unicode code points and at most 512 UTF-8 bytes, without unsupported control characters.',
  PASSWORD_CAPACITY_EXHAUSTED: 'Password processing is busy. Retry later.',
  PASSWORD_HASH_FAILED: 'Password processing failed.',
};

class PromptCancelled extends Error {}

function databaseTarget(value) {
  try {
    if (typeof value !== 'string' || value !== value.trim() || /[\p{Cc}]/u.test(value)) return null;
    const url = new URL(value);
    const database = decodeURIComponent(url.pathname.slice(1));
    const username = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if (url.protocol !== 'postgresql:' || !url.hostname || !username || !password ||
        (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) ||
        url.hash || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/.test(database) ||
        !/^(?:[A-Za-z0-9.-]+|\[[0-9a-f:.]+\])$/i.test(url.hostname)) return null;
    const options = [...url.searchParams];
    if (options.length && (options.length !== 1 || options[0][0] !== 'sslmode' ||
        !['require', 'verify-full'].includes(options[0][1]))) return null;
    return { connectionString: url.href, database, label: `${url.hostname}:${url.port || '5432'}/${database}` };
  } catch {
    return null;
  }
}

export function terminalQuestion(input, output, signal) {
  return async (label, { secret = false } = {}) => {
    if (signal?.aborted) throw new PromptCancelled();
    const sink = secret ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : output;
    const wasRaw = input.isRaw;
    const reader = createInterface({ input, output: sink, terminal: true, historySize: 0 });
    try {
      if (secret) output.write(label);
      return await new Promise((resolve, reject) => {
        const cancel = () => reject(new PromptCancelled());
        reader.once('SIGINT', cancel);
        reader.once('close', cancel);
        reader.once('error', reject);
        signal?.addEventListener('abort', cancel, { once: true });
        reader.once('close', () => signal?.removeEventListener('abort', cancel));
        if (signal?.aborted) cancel();
        else reader.question(secret ? '' : label, resolve);
      });
    } finally {
      reader.close();
      if (input.isRaw !== wasRaw) input.setRawMode(Boolean(wasRaw));
      if (secret) {
        sink.end();
        output.write('\n');
      }
    }
  };
}

async function openDatabase(target) {
  process.env.DATABASE_URL = target.connectionString;
  const { prisma, disconnectDatabase } = await import('../src/config/database.js');
  return { prisma, close: disconnectDatabase };
}

export async function runAdminCli({
  args, url, interactive, ask, write, writeError, signal, connect = openDatabase,
}) {
  const [command] = args;
  if (args.length !== 1 || !commands.has(command)) {
    writeError('Usage: node scripts/admin.js create|reset-password|deactivate');
    return 2;
  }
  const target = databaseTarget(url);
  if (!target) {
    writeError('Set SMART_BOOKSHELF_ADMIN_DATABASE_URL to an explicit PostgreSQL target.');
    return 2;
  }
  if (!interactive) {
    writeError('An interactive terminal is required for administrator changes.');
    return 2;
  }

  let connection;
  let result;
  try {
    write(`Database target ${target.label}`);
    const email = normalizeAdminEmail(await ask('Administrator email: '));
    let password;
    if (command !== 'deactivate') {
      password = await ask('Password: ', { secret: true });
      if (password !== await ask('Repeat password: ', { secret: true })) {
        writeError('Passwords do not match.');
        return 2;
      }
    }
    if (await ask(`Type ${command} to confirm this database change: `) !== command) throw new PromptCancelled();
    if (signal?.aborted) throw new PromptCancelled();
    connection = await connect(target);
    const [{ database }] = await connection.prisma.$queryRaw`SELECT current_database() AS database`;
    if (database !== target.database) throw new Error('Database identity mismatch');
    if (signal?.aborted) throw new PromptCancelled();
    switch (command) {
      case 'create': result = await provisionAdmin(connection.prisma, email, password); break;
      case 'reset-password': result = await resetAdminPassword(connection.prisma, email, password); break;
      case 'deactivate': result = await deactivateAdmin(connection.prisma, email); break;
    }
  } catch (error) {
    if (error instanceof PromptCancelled) {
      writeError('Cancelled before writing.');
      return 130;
    }
    const controlled = error instanceof AdminAccountError || error instanceof PasswordError;
    writeError((controlled && errors[error.code]) || 'Administrator operation failed. Verify the database target and migrations.');
    return 1;
  } finally {
    try { await connection?.close(); } catch { writeError('Database connection cleanup failed.'); }
  }
  write(JSON.stringify({ adminId: result.adminId, email: result.email, isActive: result.isActive }));
  return 0;
}
