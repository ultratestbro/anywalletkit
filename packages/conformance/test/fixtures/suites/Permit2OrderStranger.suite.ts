import { describeProtocolBehaviour } from '../../../src/index.js'
import { OTHER, SOURCE_TOKEN, permit2Order, planFixture, planModule } from './plan-modules.js'

// A Permit2 witness order redeemable by a contract the fixture does not declare: fails.
describeProtocolBehaviour('Permit2OrderStranger', { type: 'swap2', Protocol: planModule(permit2Order(OTHER)) as never, config: {}, fixtures: [planFixture('Permit2 order to an undeclared spender', { sourceToken: SOURCE_TOKEN })] })
