import type { Express, Request, Response } from 'express';
import { splitRemoteId } from '../shared/machines.ts';
import type { RemoteMessageRequest } from '../shared/remote.ts';
import type { AgentManager } from './manager.ts';
import { pairedError } from './manager.ts';
import type { UserAuth } from './userAuth.ts';

/**
 * ACH-375 (R12f): under "core": "rust" the Mailbox is the core's, but the paired machines stay
 * here until R13 (server/index.ts keeps its Machines). The core's comms tools reach a paired Mac's
 * agents through this bridge, which only reads and sends through manager.pairedMail
 * (server/pairedMail.ts linkMachines):
 *
 * - GET /api/internal/paired-mail: the paired agents and projects, and which machines take mail now;
 * - POST /api/internal/paired-mail/send { machineId, body }: that machine's record of the message,
 *   or its refusal as the comms tools give it (manager.ts pairedError).
 *
 * The checks, the conversation and this Mac's copy are the core's (rust/podcode-core/src/core/
 * paired_mail.rs). The desktop run key only.
 */
export function mountCorePairedMail(app: Express, manager: AgentManager, auth: UserAuth): void {
  const gate = (req: Request, res: Response): boolean => {
    res.setHeader('Cache-Control', 'no-store');
    if (auth.allowsCore?.(req.headers)) return true;
    res.status(403).json({ error: 'The core bridge requires the run key.' });
    return false;
  };
  app.get('/api/internal/paired-mail', (req, res) => {
    if (!gate(req, res)) return;
    const mail = manager.pairedMail;
    if (!mail) return void res.json({ agents: [], projects: [], canMessage: [] });
    const { agents, projects } = mail.paired();
    const machines = [...new Set(agents.flatMap(a => splitRemoteId(a.id)?.machineId ?? []))];
    res.json({ agents, projects, canMessage: machines.filter(machine => mail.canMessage(machine)) });
  });
  app.post('/api/internal/paired-mail/send', async (req, res) => {
    if (!gate(req, res)) return;
    const mail = manager.pairedMail;
    const { machineId, body } = (req.body ?? {}) as { machineId?: unknown; body?: unknown };
    if (!mail || typeof machineId !== 'string' || !body || typeof body !== 'object') {
      return void res.status(404).json({ error: 'No agent with that id. Call list_agents for the current ids.' });
    }
    try {
      res.json(await mail.send(machineId, body as RemoteMessageRequest));
    } catch (err) {
      const refused = pairedError(err);
      res.status(refused.status).json({ error: refused.message });
    }
  });
}
