"use client";
import { useMemo } from "react";
import { ConnectionProvider as CP, WalletProvider as WP } from "@solana/wallet-adapter-react";
import { WalletModalProvider as WMP } from "@solana/wallet-adapter-react-ui";

// The wallet adapter ships React 19 types; this app uses React 18. Same runtime API.
/* eslint-disable @typescript-eslint/no-explicit-any */
const ConnectionProvider = CP as any;
const WalletProvider = WP as any;
const WalletModalProvider = WMP as any;
import { RPC } from "@/lib/chain";

export default function Providers({ children }: { children: React.ReactNode }) {
  // Phantom, Solflare, Backpack etc. register themselves through the Wallet Standard.
  const wallets = useMemo(() => [], []);
  return (
    <ConnectionProvider endpoint={RPC} config={{ commitment: "confirmed" }}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
