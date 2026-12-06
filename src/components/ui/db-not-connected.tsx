import { Callout } from "./primitives";

// Shown by DB-backed pages when the deployment has no database
// attached. Never fake data, never crash the build.
export function DbNotConnected() {
  return (
    <div>
      <h1>Database not connected</h1>
      <Callout tone="amber">
        <strong>Database not connected.</strong> This deployment has no database attached, so no firm data can be
        shown. Connect a database to use this section.
      </Callout>
    </div>
  );
}
