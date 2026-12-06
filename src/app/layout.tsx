import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "OneDocket — One matter. Every side of the firm.",
  description:
    "OneDocket runs the whole file — clients, docketing, documents, time, trust and firm intelligence — on one matter record. Canadian legal practice management, Ontario first.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
