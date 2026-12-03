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

/// Per-evaluation kernel memory.
#[derive(Debug)]
pub(crate) struct Kernel {
    input: Vec<u8>,
    arena: Vec<u8>,
    /// Block start offset -> length.
    blocks: BTreeMap<u64, u64>,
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
            max_arena_bytes,
            max_output_bytes,
            output: None,
            error: None,
        }
    }

    /// Bytes allocated so far (freed blocks are not reclaimed within one evaluation).
    pub(crate) fn arena_bytes(&self) -> usize {
        self.arena.len()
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
        let new_len = (self.arena.len() as u64)
            .checked_add(len)
            .ok_or(Fault::KernelLimit)?;
        if new_len > self.max_arena_bytes as u64 {
            return Err(Fault::KernelLimit);
        }
        let offset = self.arena.len() as u64 + BASE;
        self.arena
            .resize(usize::try_from(new_len).map_err(|_| Fault::KernelLimit)?, 0);
        self.blocks.insert(offset, len);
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
}
