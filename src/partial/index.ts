import { toString as uint8ArrayToString } from 'uint8arrays/to-string'
import type { PeerId } from '@libp2p/interface'

/**
 * Utility for merging parts metadata bitmaps.
 */
export interface PartsMetadataMerger {
  /** Merge two parts metadata bitmaps */
  merge (a: Uint8Array, b: Uint8Array): Uint8Array
  /** Check if all parts are present */
  hasAllParts (metadata: Uint8Array, totalParts: number): boolean
  /** Count number of parts present */
  countParts (metadata: Uint8Array): number
  /** Get indices of set bits */
  getSetBits (metadata: Uint8Array): number[]
}

/**
 * Default implementation using bitwise OR for merging.
 */
export class BitwiseOrMerger implements PartsMetadataMerger {
  merge (a: Uint8Array, b: Uint8Array): Uint8Array {
    const result = new Uint8Array(Math.max(a.length, b.length))
    for (let i = 0; i < result.length; i++) {
      result[i] = (a[i] ?? 0) | (b[i] ?? 0)
    }
    return result
  }

  hasAllParts (metadata: Uint8Array, totalParts: number): boolean {
    const fullBytes = Math.floor(totalParts / 8)
    const remainingBits = totalParts % 8

    for (let i = 0; i < fullBytes; i++) {
      if ((metadata[i] ?? 0) !== 0xff) {
        return false
      }
    }

    if (remainingBits > 0) {
      const expectedMask = (1 << remainingBits) - 1
      if (((metadata[fullBytes] ?? 0) & expectedMask) !== expectedMask) {
        return false
      }
    }

    return true
  }

  countParts (metadata: Uint8Array): number {
    let count = 0
    for (let i = 0; i < metadata.length; i++) {
      let byte = metadata[i]
      while (byte !== 0) {
        count += byte & 1
        byte >>= 1
      }
    }
    return count
  }

  getSetBits (metadata: Uint8Array): number[] {
    const bits: number[] = []
    for (let byteIdx = 0; byteIdx < metadata.length; byteIdx++) {
      const byte = metadata[byteIdx]
      for (let bitIdx = 0; bitIdx < 8; bitIdx++) {
        if ((byte & (1 << bitIdx)) !== 0) {
          bits.push(byteIdx * 8 + bitIdx)
        }
      }
    }
    return bits
  }
}

/**
 * State of a partial message reconstruction group.
 */
interface GroupState {
  partsMetadata: Uint8Array
  partialData: Map<number, Uint8Array>
  lastUpdated: number
}

/**
 * Result of updating partial message state.
 */
export interface UpdateResult {
  /** Whether this update added new parts */
  isNew: boolean
  /** Whether the group is now complete */
  isComplete: boolean
  /** Indices of newly received parts */
  newParts: number[]
}

/**
 * Tracks the state of partial message reconstruction for a topic.
 * Manages per-group state and peer metadata with TTL-based cleanup.
 */
export class PartialMessageState {
  private readonly groupStates = new Map<string, GroupState>()
  private readonly peerMetadata = new Map<string, Map<string, Uint8Array>>()
  private cleanupTimer: ReturnType<typeof setInterval> | undefined

  constructor (
    private readonly merger: PartsMetadataMerger,
    private readonly maxGroups: number = 1000,
    private readonly groupTTL: number = 60000
  ) {}

  /**
   * Start periodic cleanup of stale groups.
   */
  start (): void {
    if (this.cleanupTimer == null) {
      this.cleanupTimer = setInterval(() => {
        this.cleanupStaleGroups()
      }, this.groupTTL / 2)
    }
  }

  /**
   * Stop periodic cleanup.
   */
  stop (): void {
    if (this.cleanupTimer != null) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
  }

  /**
   * Updates state with received partial message data.
   */
  updateFromRpc (
    peerId: PeerId,
    groupId: Uint8Array,
    partsMetadata: Uint8Array | null,
    partialData: Uint8Array | null
  ): UpdateResult {
    const groupKey = this.groupKey(groupId)
    const peerKey = peerId.toString()

    // Update peer metadata for this group
    this.updatePeerMetadata(peerKey, groupKey, partsMetadata)

    // Get or create group state
    let state = this.groupStates.get(groupKey)
    const now = Date.now()

    if (state == null) {
      // Enforce max groups limit with LRU eviction
      if (this.groupStates.size >= this.maxGroups) {
        this.evictOldestGroup()
      }

      state = {
        partsMetadata: partsMetadata ?? new Uint8Array(0),
        partialData: new Map(),
        lastUpdated: now
      }
      this.groupStates.set(groupKey, state)
    }

    // Determine new parts
    const previousMeta = state.partsMetadata
    const incomingMeta = partsMetadata ?? new Uint8Array(0)

    const previousBits = new Set(this.merger.getSetBits(previousMeta))
    const incomingBits = this.merger.getSetBits(incomingMeta)

    const newParts: number[] = []
    for (const bit of incomingBits) {
      if (!previousBits.has(bit)) {
        newParts.push(bit)
      }
    }

    // Merge metadata
    state.partsMetadata = this.merger.merge(state.partsMetadata, incomingMeta)
    state.lastUpdated = now

    // Store partial data if provided
    if (partialData != null && newParts.length > 0) {
      // Associate data with the first new part index
      state.partialData.set(newParts[0], partialData)
    }

    return {
      isNew: newParts.length > 0,
      isComplete: false, // Application must determine completeness
      newParts
    }
  }

  /**
   * Gets the current parts metadata for a group.
   */
  getPartsMetadata (groupId: Uint8Array): Uint8Array | null {
    const state = this.groupStates.get(this.groupKey(groupId))
    return state?.partsMetadata ?? null
  }

  /**
   * Gets a peer's known parts metadata for a group.
   */
  getPeerMetadata (peerId: PeerId, groupId: Uint8Array): Uint8Array | null {
    const peerKey = peerId.toString()
    const groupKey = this.groupKey(groupId)
    return this.peerMetadata.get(peerKey)?.get(groupKey) ?? null
  }

  /**
   * Updates our record of what parts a peer has for a group.
   */
  updatePeerMetadata (peerKey: string, groupKey: string, metadata: Uint8Array | null): void {
    if (metadata == null) {
      return
    }

    let peerGroups = this.peerMetadata.get(peerKey)
    if (peerGroups == null) {
      peerGroups = new Map()
      this.peerMetadata.set(peerKey, peerGroups)
    }

    const existing = peerGroups.get(groupKey)
    if (existing != null) {
      peerGroups.set(groupKey, this.merger.merge(existing, metadata))
    } else {
      peerGroups.set(groupKey, metadata)
    }
  }

  /**
   * Removes all state for this topic.
   */
  clear (): void {
    this.stop()
    this.groupStates.clear()
    this.peerMetadata.clear()
  }

  /**
   * Removes state for a specific peer (on disconnect).
   */
  removePeer (peerId: PeerId): void {
    this.peerMetadata.delete(peerId.toString())
  }

  /**
   * Removes state for a specific group (after full message received).
   */
  removeGroup (groupId: Uint8Array): void {
    const groupKey = this.groupKey(groupId)
    this.groupStates.delete(groupKey)

    // Remove this group from all peer metadata
    for (const peerGroups of this.peerMetadata.values()) {
      peerGroups.delete(groupKey)
    }
  }

  /**
   * Gets all partial data stored for a group.
   */
  getPartialData (groupId: Uint8Array): Map<number, Uint8Array> | null {
    const state = this.groupStates.get(this.groupKey(groupId))
    return state?.partialData ?? null
  }

  private groupKey (groupId: Uint8Array): string {
    return uint8ArrayToString(groupId, 'base64')
  }

  private cleanupStaleGroups (): void {
    const now = Date.now()
    const staleKeys: string[] = []

    for (const [key, state] of this.groupStates) {
      if (now - state.lastUpdated > this.groupTTL) {
        staleKeys.push(key)
      }
    }

    for (const key of staleKeys) {
      this.groupStates.delete(key)

      // Clean up peer metadata for this group
      for (const peerGroups of this.peerMetadata.values()) {
        peerGroups.delete(key)
      }
    }
  }

  private evictOldestGroup (): void {
    let oldestKey: string | null = null
    let oldestTime = Infinity

    for (const [key, state] of this.groupStates) {
      if (state.lastUpdated < oldestTime) {
        oldestTime = state.lastUpdated
        oldestKey = key
      }
    }

    if (oldestKey != null) {
      this.groupStates.delete(oldestKey)
    }
  }
}
