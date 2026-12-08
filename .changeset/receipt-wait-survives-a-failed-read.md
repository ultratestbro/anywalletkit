---
"@anywalletkit/protocol-lending-aave-evm": patch
"@anywalletkit/protocol-lending-curve-evm": patch
"@anywalletkit/protocol-lending-morpho-evm": patch
---

A failed receipt read no longer aborts an action whose approval is already sent. While a module waited for an approval to be mined, one refused request (a public RPC answering 403 or 429 to `eth_getTransactionReceipt`) threw out of the wait: the approval stayed on chain and the supply, deposit or repay behind it was never sent. The wait now asks again until `waitTimeoutMs`, and when it runs out the `NetworkError` carries the node's last reason. A reverted approval still stops at once. Found by a funded run of the Trueo module on Base through a public RPC.
