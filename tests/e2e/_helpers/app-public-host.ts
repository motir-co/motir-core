import { once } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { createEdgeServer } from '@/packages/hosting-edge/src/server';
import { APP_DOCUMENT } from './build-page-seed';
import { E2E_EDGE_CONTRACT_TOKEN } from './edge-contract-token';
import { startPreviewTlsFront } from './preview-tls-front';

// A BUILT APP'S PUBLIC HOST in the acceptance lane (Story MOTIR-9817 · MOTIR-13617).
//
// The lane runs no edge and reaches no deployed app, so this stands in for both:
//
//   browser ─TLS→ the lane's HTTPS front → the edge → the app's stand-in document
//                                            └→ the lane server's own host contract
//
// The edge here is the edge's own server code (`packages/hosting-edge`), asking the
// shipped contract over HTTP with the lane's bearer. It decides nothing by itself, so
// what a visitor meets is the product's answer. It is real HTTPS on the default port
// because the gate cookie is `__Host-` and because Playwright cannot intercept the
// target of a redirect: the spec maps the tenant domain onto `tlsPort` in Chromium.

export interface AppPublicHost {
  /** Every address the app itself was asked for, oldest first. */
  readonly served: string[];
  stop(): Promise<void>;
}

const portOf = (server: Server) => (server.address() as AddressInfo).port;

export async function startAppPublicHost(options: {
  /** The lane's own server: where the host contract and the door are. */
  readonly motirOrigin: string;
  readonly tlsPort: number;
}): Promise<AppPublicHost> {
  const served: string[] = [];
  const app = createServer((req, res) => {
    // Chromium asks for an icon on its own; it is no page a visitor opened.
    if (req.url === '/favicon.ico') {
      res.writeHead(404).end();
      return;
    }
    served.push(req.url!);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(APP_DOCUMENT);
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');

  const edge = createEdgeServer(
    {
      baseUrl: options.motirOrigin,
      contractToken: E2E_EDGE_CONTRACT_TOKEN,
      originSecretKey: 'e2e-app-public-host',
    },
    {
      fetch: (url, init) => fetch(url, init),
      transport: {
        request: (sent, onResponse) =>
          httpRequest(
            { ...sent, protocol: 'http:', hostname: '127.0.0.1', port: portOf(app) },
            onResponse,
          ),
        connect: (_origin, onReady) => connect(portOf(app), '127.0.0.1', onReady),
      },
    },
  );
  edge.listen(0, '127.0.0.1');
  await once(edge, 'listening');
  const front = await startPreviewTlsFront(options.tlsPort, `http://127.0.0.1:${portOf(edge)}`);

  return {
    served,
    async stop() {
      await front.stop();
      for (const server of [edge, app]) {
        server.closeAllConnections();
        await promisify(server.close.bind(server))();
      }
    },
  };
}
