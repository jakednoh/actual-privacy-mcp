import { installStdoutGuard } from './stdout-guard.js';

// Side-effect import: must execute before @actual-app/api loads so stdout
// remains strictly reserved for MCP JSON-RPC framing.
installStdoutGuard();
