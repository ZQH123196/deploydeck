import {
  addressesForInstance,
  formatHumanReadable,
  type AddressesCommandOptions,
  type AddressesCommandResult,
} from '../../app/instances.js'
import { emitResult, type CommandContext } from './shared.js'

export {
  ADDRESS_VARIABLE_PATTERN,
  ADDRESSES_EVIDENCE_DIRECTORY,
  ADDRESSES_LOG_FILE,
  ADDRESSES_READ_COMMAND,
  ADDRESSES_TERM,
  ADDRESSES_TIMEOUT_SECONDS,
  collectServiceAddresses,
  formatHumanReadable,
  parseAddressVariables,
  type AddressesCommandOptions,
  type AddressesCommandResult,
  type AddressesSession,
  type ServiceAddress,
} from '../../app/instances.js'

/** `addresses` 命令实现：业务在共享应用层，CLI 负责输出。 */
export async function runAddressesCommand(
  context: CommandContext,
  options: AddressesCommandOptions,
): Promise<void> {
  const result: AddressesCommandResult = await addressesForInstance(context.deps, options)
  emitResult(context, result, formatHumanReadable(result))
}
