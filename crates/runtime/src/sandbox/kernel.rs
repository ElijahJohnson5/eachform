//! Host-side implementation of the Extism kernel ABI (`extism:host/env`).
//!
//! Guests compiled by the Extism JS PDK (`extism-js`) exchange input and output through these
//! functions. Extism implements them in a separate WASM "kernel" module; here they are plain Rust
//! over a bounded byte arena owned by the store, so the only shared state is per evaluation.
//!
//! Deliberately stricter than Extism: out-of-bounds loads/stores trap instead of reading zeros,
//! the arena has a hard cap, and output larger than the limit traps at `output_set`.

use std::collections::BTreeMap;

use super::state::Fault;

/// Offsets start at 1 so that 0 stays the null handle.
const BASE: u64 = 1;

/// Accounting granule: every block's length is rounded up to a multiple of this.
const BLOCK_GRANULE: u64 = 16;
/// Host bookkeeping charged per block (its `BTreeMap` entry plus node overhead; the security review
/// measured ~37 bytes of RSS per 1-byte block). With the granule, the smallest block costs 64
/// bytes of the kernel limit, so 1 MiB allows at most 16,384 blocks.
const BLOCK_OVERHEAD: u64 = 48;

/// What one block of `len` bytes costs against the kernel limit.
fn block_charge(len: u64) -> Option<u64> {
    len.checked_next_multiple_of(BLOCK_GRANULE)?
        .checked_add(BLOCK_OVERHEAD)
}

/// Per-evaluation kernel memory.
///
/// The limit covers what the kernel costs the host, not just the bytes the guest asked for: each
/// block is charged its length rounded up to [`BLOCK_GRANULE`] plus [`BLOCK_OVERHEAD`], and the
/// arena's capacity never grows past the limit (security review finding 6: before, a loop of
/// `alloc(1)` turned a 1 MiB limit into ~37 MiB of uncounted block metadata).
#[derive(Debug)]
pub(crate) struct Kernel {
    input: Vec<u8>,
    arena: Vec<u8>,
    /// Block start offset -> length.
    blocks: BTreeMap<u64, u64>,
    /// Bytes charged against `max_arena_bytes` so far (never decreases: freed blocks are not
    /// reclaimed within one evaluation).
    charged: u64,
    max_arena_bytes: usize,
    max_output_bytes: usize,
    output: Option<(u64, u64)>,
    error: Option<u64>,
}

impl Kernel {
    pub(crate) fn new(input: Vec<u8>, max_arena_bytes: usize, max_output_bytes: usize) -> Self {
        Self {
            input,
            arena: Vec::new(),
            blocks: BTreeMap::new(),
            charged: 0,
            max_arena_bytes,
            max_output_bytes,
            output: None,
            error: None,
        }
    }

    /// Bytes charged against the kernel limit so far: block data plus per-block bookkeeping.
    pub(crate) fn charged_bytes(&self) -> usize {
        usize::try_from(self.charged).unwrap_or(usize::MAX)
    }

    fn index(&self, offset: u64, len: u64) -> Result<usize, Fault> {
        let start = offset.checked_sub(BASE).ok_or(Fault::KernelOutOfBounds)?;
        let end = start.checked_add(len).ok_or(Fault::KernelOutOfBounds)?;
        if end > self.arena.len() as u64 {
            return Err(Fault::KernelOutOfBounds);
        }
        usize::try_from(start).map_err(|_| Fault::KernelOutOfBounds)
    }

    pub(crate) fn alloc(&mut self, len: u64) -> Result<u64, Fault> {
        if len == 0 {
            return Ok(0);
        }
        let limit = self.max_arena_bytes as u64;
        let charged = block_charge(len)
            .and_then(|charge| self.charged.checked_add(charge))
            .filter(|charged| *charged <= limit)
            .ok_or(Fault::KernelLimit)?;
        // `len <= charge <= limit`, and the arena only holds data, so it stays within the limit.
        let new_len = usize::try_from(len)
            .ok()
            .and_then(|len| self.arena.len().checked_add(len))
            .ok_or(Fault::KernelLimit)?;
        if new_len > self.arena.capacity() {
            // Grow geometrically for amortized O(1) allocs, but never reserve past the limit, so
            // the arena's real footprint is bounded too. A failed reservation is the limit, not
            // a process abort.
            let target = new_len.max(self.arena.capacity().saturating_mul(2));
            let target = target.min(self.max_arena_bytes).max(new_len);
            self.arena
                .try_reserve_exact(target - self.arena.len())
                .map_err(|_| Fault::KernelLimit)?;
        }
        let offset = self.arena.len() as u64 + BASE;
        self.arena.resize(new_len, 0);
        self.blocks.insert(offset, len);
        self.charged = charged;
        Ok(offset)
    }

    pub(crate) fn free(&mut self, offset: u64) {
        self.blocks.remove(&offset);
    }

    pub(crate) fn length(&self, offset: u64) -> u64 {
        self.blocks.get(&offset).copied().unwrap_or(0)
    }

    pub(crate) fn load_u8(&self, offset: u64) -> Result<u8, Fault> {
        let i = self.index(offset, 1)?;
        self.arena.get(i).copied().ok_or(Fault::KernelOutOfBounds)
    }

    pub(crate) fn load_u64(&self, offset: u64) -> Result<u64, Fault> {
        let i = self.index(offset, 8)?;
        let bytes = self.arena.get(i..i + 8).ok_or(Fault::KernelOutOfBounds)?;
        let array: [u8; 8] = bytes.try_into().map_err(|_| Fault::KernelOutOfBounds)?;
        Ok(u64::from_le_bytes(array))
    }

    pub(crate) fn store_u8(&mut self, offset: u64, value: u8) -> Result<(), Fault> {
        let i = self.index(offset, 1)?;
        let slot = self.arena.get_mut(i).ok_or(Fault::KernelOutOfBounds)?;
        *slot = value;
        Ok(())
    }

    pub(crate) fn store_u64(&mut self, offset: u64, value: u64) -> Result<(), Fault> {
        let i = self.index(offset, 8)?;
        let slot = self
            .arena
            .get_mut(i..i + 8)
            .ok_or(Fault::KernelOutOfBounds)?;
        slot.copy_from_slice(&value.to_le_bytes());
        Ok(())
    }

    pub(crate) fn input_length(&self) -> u64 {
        self.input.len() as u64
    }

    /// Out-of-range reads return 0, matching Extism's bounds-checked kernel.
    pub(crate) fn input_load_u8(&self, offset: u64) -> u8 {
        usize::try_from(offset)
            .ok()
            .and_then(|i| self.input.get(i))
            .copied()
            .unwrap_or(0)
    }

    /// Out-of-range reads return 0, matching Extism's bounds-checked kernel.
    pub(crate) fn input_load_u64(&self, offset: u64) -> u64 {
        usize::try_from(offset)
            .ok()
            .and_then(|i| self.input.get(i..i.checked_add(8)?))
            .and_then(|bytes| <[u8; 8]>::try_from(bytes).ok())
            .map_or(0, u64::from_le_bytes)
    }

    pub(crate) fn output_set(&mut self, offset: u64, len: u64) -> Result<(), Fault> {
        if len > self.max_output_bytes as u64 {
            return Err(Fault::OutputTooLarge(len));
        }
        self.index(offset, len)?;
        self.output = Some((offset, len));
        Ok(())
    }

    pub(crate) fn error_set(&mut self, offset: u64) {
        self.error = (offset != 0).then_some(offset);
    }

    pub(crate) fn output(&self) -> Option<&[u8]> {
        let (offset, len) = self.output?;
        let i = self.index(offset, len).ok()?;
        self.arena.get(i..i + usize::try_from(len).ok()?)
    }

    /// Whether the guest reported an error: any non-zero `error_set` offset, valid or not
    /// (security review finding 11: an out-of-range offset used to be dropped silently, letting a
    /// guest that reported an error still be allowed). `error_set(0)` clears it, as in Extism.
    pub(crate) fn has_error(&self) -> bool {
        self.error.is_some()
    }

    /// The reported error text, when its offset names a readable block.
    pub(crate) fn error(&self) -> Option<&[u8]> {
        let offset = self.error?;
        let len = self.length(offset);
        let i = self.index(offset, len).ok()?;
        self.arena.get(i..i + usize::try_from(len).ok()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_bounds() {
        let mut k = Kernel::new(b"0123456789".to_vec(), 64, 16);
        assert_eq!(k.alloc(0), Ok(0));
        let a = k.alloc(8).unwrap();
        k.store_u64(a, 0x0102_0304_0506_0708).unwrap();
        assert_eq!(k.load_u64(a).unwrap(), 0x0102_0304_0506_0708);
        assert_eq!(k.length(a), 8);
        assert_eq!(k.load_u8(a + 8), Err(Fault::KernelOutOfBounds));
        assert_eq!(k.store_u64(a + 1, 0), Err(Fault::KernelOutOfBounds));
        assert_eq!(k.load_u8(0), Err(Fault::KernelOutOfBounds));
        assert_eq!(k.input_load_u64(0), u64::from_le_bytes(*b"01234567"));
        assert_eq!(k.input_load_u64(3), 0);
        assert_eq!(k.input_load_u8(9), b'9');
        assert_eq!(k.input_load_u8(10), 0);
        assert_eq!(k.input_load_u64(u64::MAX), 0);
        assert_eq!(k.alloc(57), Err(Fault::KernelLimit));
        assert_eq!(k.output_set(a, 17), Err(Fault::OutputTooLarge(17)));
        k.output_set(a, 8).unwrap();
        assert_eq!(k.output().unwrap().len(), 8);
        k.free(a);
        assert_eq!(k.length(a), 0);
        assert_eq!(k.alloc(u64::MAX), Err(Fault::KernelLimit));
    }

    #[test]
    fn any_error_offset_is_an_error() {
        let mut k = Kernel::new(Vec::new(), 1024, 16);
        assert!(!k.has_error());
        for offset in [u64::MAX, 0x7fff_ffff, 2] {
            k.error_set(offset);
            assert!(k.has_error(), "{offset}");
            assert_eq!(k.error(), None);
        }
        let a = k.alloc(4).unwrap();
        k.error_set(a);
        assert_eq!(k.error(), Some(&[0_u8; 4][..]));
        k.error_set(0);
        assert!(!k.has_error());
    }

    #[test]
    fn block_bookkeeping_counts_toward_the_limit() {
        let limit = 1024 * 1024;
        let mut k = Kernel::new(Vec::new(), limit, 16);
        let mut blocks = 0;
        while k.alloc(1).is_ok() {
            blocks += 1;
        }
        // Each 1-byte block costs 64 bytes: 1 MiB allows exactly 16,384 of them.
        assert_eq!(blocks, 16_384);
        assert_eq!(k.charged_bytes(), limit);
        assert_eq!(k.blocks.len(), 16_384);
        assert_eq!(k.arena.len(), 16_384);
        // Freeing does not refund the charge (nothing is reclaimed within an evaluation).
        k.free(1);
        assert_eq!(k.alloc(1), Err(Fault::KernelLimit));
    }

    #[test]
    fn arena_capacity_never_exceeds_the_limit() {
        let limit = 1000 * 1000;
        let mut k = Kernel::new(Vec::new(), limit, 16);
        while k.alloc(4000).is_ok() {}
        assert!(k.charged_bytes() <= limit);
        assert!(k.arena.capacity() <= limit, "{}", k.arena.capacity());
        assert_eq!(block_charge(1), Some(64));
        assert_eq!(block_charge(16), Some(64));
        assert_eq!(block_charge(17), Some(80));
        assert_eq!(block_charge(u64::MAX), None);
    }
}
