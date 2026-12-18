import { NextResponse } from 'next/server';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';
import { parseApplicationAccessRequest } from '@/lib/hosting/applicationAccessRequest';
import { productionRouteErrorResponse } from '@/lib/hosting/productionPanelErrors';
import { productionPanelService } from '@/lib/services/productionPanelService';

// WHO MAY OPEN a Motir repository's production application (MOTIR-12966):
// `members_only` (the default) or `public`.
//
// GET → 200 ApplicationAccessDto `{ access, editable }`. Open to anyone who can
// browse the project; `editable` is true for a project administrator. A
// repository with no production application yet answers `access: null`.
//
// PUT `{ access: 'members_only' | 'public' }` → 200 ApplicationAccessDto. The
// host contract answers the new value on its next read, with no redeploy. The
// route does not pre-check permission: the access service is the authority.
// Refusals: 400 `invalid_application_access`, 403
// `application_access_not_permitted` (not an administrator), 409
// `no_application`, 404 (a repository the viewer cannot have, or a customer
// one). No session is 401.

type Params = { params: Promise<{ key: string; rowId: string }> };

export async function GET(_req: Request, { params }: Params): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { ctx } = gate;

  const { key, rowId } = await params;
  try {
    return NextResponse.json(
      await productionPanelService.getAccess({
        projectKey: key,
        projectRepositoryId: rowId,
        actor: ctx,
      }),
    );
  } catch (err) {
    const mapped = productionRouteErrorResponse(err);
    if (mapped) return mapped;
    throw err;
  }
}

export async function PUT(req: Request, { params }: Params): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { ctx } = gate;

  const { key, rowId } = await params;
  try {
    const body: unknown = await req.json().catch(() => null);
    return NextResponse.json(
      await productionPanelService.setAccess({
        projectKey: key,
        projectRepositoryId: rowId,
        actor: ctx,
        access: parseApplicationAccessRequest(body),
      }),
    );
  } catch (err) {
    const mapped = productionRouteErrorResponse(err);
    if (mapped) return mapped;
    throw err;
  }
}
