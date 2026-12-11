import { NextResponse } from "next/server";
import { CONNECT_PROVIDERS, providerConfigured, requireConnectActor } from "@/lib/connect-host";
export const dynamic = "force-dynamic";
export async function GET() {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  return NextResponse.json({ providers: CONNECT_PROVIDERS.map((p) => ({ id: p.id, name: p.name, capabilities: p.capabilities, configured: providerConfigured(p.id), conferencingOnly: "conferencingOnly" in p ? p.conferencingOnly : false })) });
}
