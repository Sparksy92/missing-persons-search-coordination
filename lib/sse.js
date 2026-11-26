/**
 * Realtime Server-Sent Events hub, adapted from halloween-tracking-app
 * lib/sseHub.js for this project. Channels: 'public' and 'ops'.
 * Zero external runtime dependencies.
 */

export class SSEHub {
  constructor(options = {}) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs || 15000;
    /** @type {Map<string, Set<{res: import('node:http').ServerResponse}>>} */
    this.channels = new Map();
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), this.heartbeatIntervalMs);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  channel(name) {
    let set = this.channels.get(name);
    if (!set) {
      set = new Set();
      this.channels.set(name, set);
    }
    return set;
  }

  sendHeartbeat() {
    for (const clients of this.channels.values()) {
      for (const client of clients) {
        try {
          client.res.write(': ping\n\n');
          if (typeof client.res.flush === 'function') client.res.flush();
        } catch {
          this.removeClient(client);
        }
      }
    }
  }

  addClient(channelName, res, req) {
    // Headers are only written for the first channel a response joins;
    // the same res may subscribe to multiple channels ('public' + 'ops').
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      if (res.flushHeaders) res.flushHeaders();
    }

    const client = { res, channel: channelName };
    this.channel(channelName).add(client);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.removeClient(client);
    };
    res.on('close', cleanup);
    res.on('finish', cleanup);
    res.on('error', cleanup);
    if (req) {
      req.on('close', cleanup);
      req.on('aborted', cleanup);
    }
    return client;
  }

  removeClient(client) {
    const set = this.channels.get(client.channel);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) this.channels.delete(client.channel);
  }

  broadcast(channelName, eventType, data) {
    const clients = this.channels.get(channelName);
    if (!clients || clients.size === 0) return;
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    const message = `event: ${eventType}\ndata: ${payload}\n\n`;
    for (const client of Array.from(clients)) {
      try {
        client.res.write(message);
        if (typeof client.res.flush === 'function') client.res.flush();
      } catch {
        this.removeClient(client);
      }
    }
  }

  broadcastAll(eventType, data) {
    this.broadcast('public', eventType, data);
    this.broadcast('ops', eventType, data);
  }

  closeAll() {
    clearInterval(this.heartbeatTimer);
    for (const clients of this.channels.values()) {
      for (const client of clients) {
        try { client.res.end(); } catch { /* ignore */ }
      }
    }
    this.channels.clear();
  }
}
