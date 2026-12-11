import { runAdminCli, terminalQuestion } from './admin-cli.js';

const cancellation = new AbortController();
const cancel = () => cancellation.abort();
process.on('SIGINT', cancel);
try {
  process.exitCode = await runAdminCli({
    args: process.argv.slice(2),
    url: process.env.SMART_BOOKSHELF_ADMIN_DATABASE_URL,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stdin.setRawMode),
    signal: cancellation.signal,
    ask: terminalQuestion(process.stdin, process.stdout, cancellation.signal),
    write: (line) => console.log(line),
    writeError: (line) => console.error(line),
  });
} finally {
  process.off('SIGINT', cancel);
}
