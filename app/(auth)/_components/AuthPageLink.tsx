import Link from 'next/link';
import type { ReactNode } from 'react';
import {
  withPendingGatewayRequest,
  type PendingGatewayRequest,
} from '@/lib/oauth/pendingGatewayRequest';

/**
 * A link between the auth pages — sign-in, sign-up and password reset — that
 * keeps the gateway's pending request (Story MOTIR-12632 · Subtask MOTIR-12643).
 *
 * With no request it is the `next/link` every one of these links is today, at
 * the same address. With one it is a PLAIN anchor to the same page with the
 * request in `next`: sign-in and sign-up send a signed-in person straight on to
 * the request, and opening the authorize request issues a code, so a link that
 * carries it is never fetched ahead or followed by an in-app navigation — only
 * opened by the browser when the person clicks it.
 */
export function AuthPageLink({
  href,
  request,
  className,
  children,
}: {
  href: string;
  request: PendingGatewayRequest | null;
  className?: string;
  children: ReactNode;
}) {
  if (request) {
    return (
      <a href={withPendingGatewayRequest(href, request)} className={className}>
        {children}
      </a>
    );
  }
  return (
    <Link href={href} className={className}>
      {children}
    </Link>
  );
}
