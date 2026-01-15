import { expect } from 'aegir/chai'
import { generateKeyPair } from '@libp2p/crypto/keys'
import { peerIdFromPrivateKey } from '@libp2p/peer-id'
import type { PeerId } from '@libp2p/interface'
import { BitwiseOrMerger, PartialMessageState } from '../../src/partial/index.js'

describe('BitwiseOrMerger', () => {
  it('should merge two metadata arrays using bitwise OR', () => {
    const merger = new BitwiseOrMerger()
    const a = new Uint8Array([0b00001111, 0b00000000])
    const b = new Uint8Array([0b11110000, 0b00001111])
    const result = merger.merge(a, b)
    expect(result).to.deep.equal(new Uint8Array([0b11111111, 0b00001111]))
  })

  it('should handle empty arrays', () => {
    const merger = new BitwiseOrMerger()
    const a = new Uint8Array([])
    const b = new Uint8Array([])
    const result = merger.merge(a, b)
    expect(result).to.deep.equal(new Uint8Array([]))
  })

  it('should handle single byte arrays', () => {
    const merger = new BitwiseOrMerger()
    const a = new Uint8Array([0b10101010])
    const b = new Uint8Array([0b01010101])
    const result = merger.merge(a, b)
    expect(result).to.deep.equal(new Uint8Array([0b11111111]))
  })

  it('should be commutative', () => {
    const merger = new BitwiseOrMerger()
    const a = new Uint8Array([0b00001111, 0b11110000])
    const b = new Uint8Array([0b11110000, 0b00001111])
    expect(merger.merge(a, b)).to.deep.equal(merger.merge(b, a))
  })
})

describe('PartialMessageState', () => {
  const groupId = new Uint8Array([1, 2, 3, 4])
  let peer1: PeerId
  let peer2: PeerId
  let state: PartialMessageState

  before(async () => {
    const key1 = await generateKeyPair('Ed25519')
    const key2 = await generateKeyPair('Ed25519')
    peer1 = peerIdFromPrivateKey(key1)
    peer2 = peerIdFromPrivateKey(key2)
  })

  beforeEach(() => {
    const merger = new BitwiseOrMerger()
    state = new PartialMessageState(merger)
  })

  afterEach(() => {
    state.stop()
  })

  describe('updateFromRpc', () => {
    it('should store peer metadata for a group', () => {
      const metadata = new Uint8Array([0b00000001, 0b00000000])
      state.updateFromRpc(peer1, groupId, metadata, null)

      expect(state.getPartsMetadata(groupId)).to.deep.equal(metadata)
      expect(state.getPeerMetadata(peer1, groupId)).to.deep.equal(metadata)
    })

    it('should merge metadata from multiple peers', () => {
      const meta1 = new Uint8Array([0b00000001, 0b00000000])
      const meta2 = new Uint8Array([0b00000010, 0b00000000])

      state.updateFromRpc(peer1, groupId, meta1, null)
      state.updateFromRpc(peer2, groupId, meta2, null)

      // Group metadata should be merged
      expect(state.getPartsMetadata(groupId)).to.deep.equal(
        new Uint8Array([0b00000011, 0b00000000])
      )
    })

    it('should return null for unknown group', () => {
      expect(state.getPartsMetadata(groupId)).to.be.null
      expect(state.getPeerMetadata(peer1, groupId)).to.be.null
    })
  })

  describe('removeGroup', () => {
    it('should remove all data for a group', () => {
      const metadata = new Uint8Array([0b00000001, 0b00000000])
      state.updateFromRpc(peer1, groupId, metadata, null)

      expect(state.getPartsMetadata(groupId)).to.not.be.null

      state.removeGroup(groupId)

      expect(state.getPartsMetadata(groupId)).to.be.null
    })
  })

  describe('removePeer', () => {
    it('should remove peer data but keep group metadata', () => {
      const meta1 = new Uint8Array([0b00000001, 0b00000000])
      const meta2 = new Uint8Array([0b00000010, 0b00000000])

      state.updateFromRpc(peer1, groupId, meta1, null)
      state.updateFromRpc(peer2, groupId, meta2, null)

      state.removePeer(peer1)

      expect(state.getPeerMetadata(peer1, groupId)).to.be.null
      expect(state.getPeerMetadata(peer2, groupId)).to.deep.equal(meta2)
      // Group metadata remains merged
      expect(state.getPartsMetadata(groupId)).to.deep.equal(
        new Uint8Array([0b00000011, 0b00000000])
      )
    })
  })

  describe('clear', () => {
    it('should remove all groups and peers', () => {
      const metadata = new Uint8Array([0b00000001, 0b00000000])
      state.updateFromRpc(peer1, groupId, metadata, null)

      state.clear()

      expect(state.getPartsMetadata(groupId)).to.be.null
    })
  })

  describe('start/stop', () => {
    it('should not throw when started/stopped multiple times', () => {
      expect(() => state.start()).to.not.throw()
      expect(() => state.start()).to.not.throw()
      expect(() => state.stop()).to.not.throw()
      expect(() => state.stop()).to.not.throw()
    })
  })
})
