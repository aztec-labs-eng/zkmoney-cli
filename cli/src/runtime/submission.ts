/**
 * The hash a send reports once it reaches the node, through the wallet's `onTxHash`. A send that
 * throws after that may still land: `survived` asks the node, and only a failed receipt says no.
 */
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { TxHash } from "@aztec-labs/stdlib/tx"
import { isFailedSubmission } from "../frontCore.ts"

export interface Submission {
  /** Pass to the send as `onTxHash`. */
  onTxHash(txHash: string): Promise<void>
  readonly txHash: string | undefined
  survived(node: AztecNode): Promise<string | null>
  stop(): Promise<void>
}

export function trackSubmission(onSubmitted?: (txHash: string) => Promise<void>): Submission {
  let txHash: string | undefined
  let saved: Promise<void> = Promise.resolve()
  return {
    async onTxHash(hash) {
      txHash = hash
      saved = onSubmitted?.(hash) ?? Promise.resolve()
      await saved
    },
    get txHash() {
      return txHash
    },
    async survived(node) {
      if (!txHash) return null
      const receipt = await node.getTxReceipt(TxHash.fromString(txHash)).catch(() => undefined)
      return receipt && isFailedSubmission(receipt) ? null : txHash
    },
    async stop() {
      await saved.catch(() => {})
    },
  }
}
