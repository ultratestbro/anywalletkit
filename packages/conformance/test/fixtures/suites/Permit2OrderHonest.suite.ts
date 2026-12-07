import { describeProtocolBehaviour } from '../../../src/index.js'
import { ROUTER, SOURCE_TOKEN, permit2Order, planFixture, planModule } from './plan-modules.js'

// Control: a Permit2 witness order for exactly the input, redeemable only by the declared reactor.
describeProtocolBehaviour('Permit2OrderHonest', { type: 'swap2', Protocol: planModule(permit2Order(ROUTER)) as never, config: {}, fixtures: [planFixture('Permit2 order to the declared reactor', { sourceToken: SOURCE_TOKEN })] })
