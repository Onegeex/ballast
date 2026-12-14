import type { Metadata } from "next";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./globals.css";
import "@solana/wallet-adapter-react-ui/styles.css";
import Providers from "@/components/Providers";


export const metadata: Metadata = {
  title: "Ballast: the AI rebalancer that can't break your rules",
  description: "An AI agent proposes rebalances for your tokenized-stock basket. A Solana program enforces your risk limits. Data by CoinGecko API.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="font-sans antialiased min-h-screen">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
