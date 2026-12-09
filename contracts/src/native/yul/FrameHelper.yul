/// EIP-8141 opcode helper (revision f1bcca1b; opcodes common to f1bcca1b and 7188434).
/// Contains NO logic: it only executes one EIP-8141 opcode per call and returns the raw value. It is meant to be reached by DELEGATECALL
/// from the account (so ADDRESS stays the account, which APPROVE requires). All authentication and structure rules live in Solidity.
///
/// calldata: op(1) || a(32) || b(32) || c(32) || d(32)   (unused words may be omitted)
///   0x01 TXPARAM(a)                         -> 32 bytes
///   0x02 FRAMEPARAM(param=a, frameIndex=b)  -> 32 bytes
///   0x03 FRAMEDATALOAD(offset=a, frame=b)   -> 32 bytes
///   0x04 FRAMEDATACOPY(memOffset=a, dataOffset=b, length=c, frame=d) -> returns the copied c bytes
///   0x05 APPROVE(offset=a, length=b, scope=c)  (exits this call frame successfully with return data memory[a:a+b])
/// Anything else reverts. No storage, no calls, no value, no state access.
object "FrameHelper" {
    code {
        datacopy(0, dataoffset("rt"), datasize("rt"))
        return(0, datasize("rt"))
    }
    object "rt" {
        code {
            let op := shr(248, calldataload(0))
            let a := calldataload(1)
            let b := calldataload(33)
            let c := calldataload(65)
            let d := calldataload(97)
            switch op
            case 1 { mstore(0, verbatim_1i_1o(hex"b0", a)) return(0, 32) }
            case 2 { mstore(0, verbatim_2i_1o(hex"b3", b, a)) return(0, 32) }
            case 3 { mstore(0, verbatim_2i_1o(hex"b1", a, b)) return(0, 32) }
            case 4 {
                // bound the copy so a bad argument cannot expand memory without limit
                if gt(c, 0x10000) { revert(0, 0) }
                verbatim_4i_0o(hex"b2", a, b, c, d)
                return(a, c)
            }
            case 5 { verbatim_3i_0o(hex"aa", a, b, c) }
            default { revert(0, 0) }
        }
    }
}
