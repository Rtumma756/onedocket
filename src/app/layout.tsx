import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "SecurCase® — Legal Matters Made Simple.",
  description:
    "SecurCase runs the whole file — clients, matters, documents, time, trust and firm intelligence — on one matter record. Canadian legal practice management, Ontario first. Beta.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
