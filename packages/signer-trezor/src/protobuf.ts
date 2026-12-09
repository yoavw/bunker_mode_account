// Loads ONLY the protobuf message definitions this signer needs (common, management,
// Ethereum, EIP-712). Everything comes from the MIT-licensed @trezor/protobuf package.
import { protobufManager } from '@trezor/protobuf';
import * as messages from '@trezor/protobuf/lib/definitions/messages_pb.js';
import * as common from '@trezor/protobuf/lib/definitions/messages-common_pb.js';
import * as management from '@trezor/protobuf/lib/definitions/messages-management_pb.js';
import * as ethereum from '@trezor/protobuf/lib/definitions/messages-ethereum_pb.js';
import * as eip712 from '@trezor/protobuf/lib/definitions/messages-ethereum-eip712_pb.js';

let loaded = false;
export function loadTrezorProtobuf(): typeof protobufManager {
  if (!loaded) {
    protobufManager.load([messages, common, management, ethereum, eip712] as never);
    loaded = true;
  }
  return protobufManager;
}
