cask "nix-ir" do
  version "3.26.3"
  sha256 "89ca2472cf071a20213d64f86571bd3271b72c1440c30f41fb73ed599970053a"

  url "https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/38699933e624b205b46257a11fa5afa55f1bbca6"
  name "NIX-IR Local"
  desc "Install and verify the Codex plugin and macOS Composer after user approval"
  homepage "https://github.com/mac-automation-lab/NIX_IR_Local"

  depends_on macos: :ventura
  depends_on formula: "pnpm@10"

  installer script: {
    executable:   "/bin/bash",
    args:         ["#{staged_path}/NIX_IR_Local-38699933e624b205b46257a11fa5afa55f1bbca6/scripts/nix-ir-setup", "setup"],
    sudo:         false,
    must_succeed: true,
  }

  binary "NIX_IR_Local-38699933e624b205b46257a11fa5afa55f1bbca6/scripts/nix-ir-setup", target: "nix-ir-setup"

  caveats <<~EOS
    Use Check for Updates in the Composer skull menu for future releases.
    Review only the three NIX-IR Local hooks in Codex and Composer accessibility in macOS.
    Verification runs automatically. Check again with nix-ir-setup verify.
    Removing this setup tool keeps your plugin, app, settings and history.
  EOS
end
