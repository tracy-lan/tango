// Standalone replacement for @hatch/space-sdk/client's OneScreen:
// a full-viewport column whose Fill region takes the remaining height
// (optionally scrolling). In Muse the SDK also handled hosting chrome
// offsets; on the open web the dynamic viewport height is enough.
import type { ReactNode } from "react";

function Fill({ children, scroll }: { children: ReactNode; scroll?: boolean }) {
  return (
    <div
      className={
        scroll ? "min-h-0 flex-1 overflow-y-auto" : "min-h-0 flex-1 overflow-hidden"
      }
    >
      {children}
    </div>
  );
}

export function OneScreen({ children }: { children: ReactNode }) {
  return <div className="flex h-dvh flex-col overflow-hidden">{children}</div>;
}
OneScreen.Fill = Fill;
