import express from 'express';
import http from 'http';
import path from 'path';
import dotenv from 'dotenv';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';
import {
  personalizeLeadOutreach,
  suggestInboxReplies,
  classifyInboundReply,
} from './src/server/aiService.ts';
import { whatsappManager } from './src/server/whatsappService.ts';
import { getGmailProfile, sendGmailMessage, listGmailMessages } from './src/server/gmailService.ts';

dotenv.config();

async function bootstrap() {
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  app.use(express.json({ limit: '10mb' }));

  // Handle WebSocket upgrade exclusively for /ws/whatsapp so Vite HMR doesn't conflict
  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (pathname === '/ws/whatsapp') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    }
  });

  wss.on('connection', (ws: WebSocket) => {
    // Send current session snapshots on connect
    for (const snap of whatsappManager.listSessions()) {
      ws.send(JSON.stringify({ type: 'session_update', session: snap }));
    }
    const unsubscribe = whatsappManager.subscribe((event) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(event));
      }
    });
    ws.on('close', () => {
      unsubscribe();
    });
  });

  // Restore persisted WhatsApp auth sessions cleanly in background
  void whatsappManager.restorePersistedSessions();

  // --- Health ---
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, timestamp: new Date().toISOString() });
  });

  // --- WhatsApp Multi-Device Routes ---
  app.get('/api/whatsapp/sessions', (_req, res) => {
    res.json({ sessions: whatsappManager.listSessions() });
  });

  app.post('/api/whatsapp/sessions/start', async (req, res) => {
    try {
      const { sessionId } = req.body as { sessionId?: string };
      const id = sessionId || `wa_${Date.now()}`;
      const snapshot = await whatsappManager.startSession(id);
      res.json({ session: snapshot });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to start WhatsApp session' });
    }
  });

  app.get('/api/whatsapp/sessions/:sessionId', (req, res) => {
    const snap = whatsappManager.getSessionSnapshot(req.params.sessionId);
    if (!snap) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json({ session: snap });
  });

  app.post('/api/whatsapp/send', async (req, res) => {
    try {
      const { sessionId, toPhoneE164, text } = req.body as {
        sessionId: string;
        toPhoneE164: string;
        text: string;
      };
      if (!sessionId || !toPhoneE164 || !text) {
        res.status(400).json({ error: 'sessionId, toPhoneE164, and text are required.' });
        return;
      }
      const result = await whatsappManager.sendMessage({ sessionId, toPhoneE164, text });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'WhatsApp send failed' });
    }
  });

  app.post('/api/whatsapp/sessions/:sessionId/logout', async (req, res) => {
    try {
      await whatsappManager.logoutSession(req.params.sessionId);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Logout failed' });
    }
  });

  // --- Gmail API Routes (Bearer Access Token from Client OAuth) ---
  app.get('/api/gmail/profile', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing Bearer OAuth token' });
      return;
    }
    try {
      const profile = await getGmailProfile(authHeader.slice(7));
      res.json(profile);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gmail profile error' });
    }
  });

  app.get('/api/gmail/inbox', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing Bearer OAuth token' });
      return;
    }
    try {
      const maxResults = Number(req.query.maxResults || 20);
      const messages = await listGmailMessages(authHeader.slice(7), maxResults);
      res.json({ messages });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gmail inbox sync error' });
    }
  });

  app.post('/api/gmail/send', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing Bearer OAuth token' });
      return;
    }
    try {
      const { fromEmail, toEmail, subject, body, threadId, inReplyTo } = req.body as {
        fromEmail: string;
        toEmail: string;
        subject: string;
        body: string;
        threadId?: string;
        inReplyTo?: string;
      };
      if (!fromEmail || !toEmail || !body) {
        res.status(400).json({ error: 'fromEmail, toEmail, and body are required.' });
        return;
      }
      const result = await sendGmailMessage({
        accessToken: authHeader.slice(7),
        fromEmail,
        toEmail,
        subject: subject || 'Following up',
        body,
        threadId,
        inReplyTo,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gmail send error' });
    }
  });

  // --- Server-Side Gemini AI Routes ---
  app.post('/api/ai/personalize', async (req, res) => {
    try {
      const { lead, missionPrompt, preferredChannel } = req.body;
      if (!lead?.businessName || !missionPrompt) {
        res.status(400).json({ error: 'lead.businessName and missionPrompt are required.' });
        return;
      }
      const result = await personalizeLeadOutreach({ lead, missionPrompt, preferredChannel });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'AI personalization error' });
    }
  });

  app.post('/api/ai/suggest-replies', async (req, res) => {
    try {
      const { leadName, leadCategory, leadCity, channel, messages } = req.body;
      if (!leadName || !Array.isArray(messages)) {
        res.status(400).json({ error: 'leadName and messages array are required.' });
        return;
      }
      const replies = await suggestInboxReplies({ leadName, leadCategory, leadCity, channel, messages });
      res.json({ replies });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'AI reply suggestion error' });
    }
  });

  app.post('/api/ai/classify-reply', async (req, res) => {
    try {
      const { messageBody, businessName } = req.body;
      if (!messageBody || !businessName) {
        res.status(400).json({ error: 'messageBody and businessName are required.' });
        return;
      }
      const classification = await classifyInboundReply({ messageBody, businessName });
      res.json(classification);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'AI classification error' });
    }
  });

  // --- Vite Middleware in Dev / Static dist in Production ---
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  server.listen(port, '0.0.0.0', () => {
    console.log(`PulseFlow AI listening on http://0.0.0.0:${port}`);
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
