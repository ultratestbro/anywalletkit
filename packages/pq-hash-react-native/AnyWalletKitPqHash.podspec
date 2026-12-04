require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'AnyWalletKitPqHash'
  s.version        = package['version']
  s.summary        = 'Native leanSPHINCS signer for Any Wallet Kit wallets'
  s.description    = package['description']
  s.license        = package['license']
  s.author         = 'Any Wallet Kit'
  s.homepage       = 'https://docs.anywallet.tech'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/ultratestbro/anywalletkit.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # This podspec is at the package root, not in ios/: the C core in cpp/ is shared with Android,
  # and a pod cannot take sources from above its own directory.
  s.source_files = 'ios/*.swift', 'cpp/lean_sphincs.{c,h}'
  # Public, so the Swift half of this pod sees the C functions through the pod's own module.
  s.public_header_files = 'cpp/lean_sphincs.h'
  # -O2 in every configuration: at -O0 a signature takes four times as long.
  s.compiler_flags = '-O2'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule',
    'GCC_C_LANGUAGE_STANDARD' => 'c99'
  }
end
