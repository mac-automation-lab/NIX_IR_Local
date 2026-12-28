cask "nix-ir" do
  version "3.26.0"
  sha256 "a41ecece2c8bbb05110db9fd284765ee4d6de0f048af4657ab87da3393914864"

  url "https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/d97b393fdba814b043317e1b12e0a6df79b9eae7"
  name "NIX-IR Local"
  desc "Install and verify the Codex plugin and macOS Composer after user approval"
  homepage "https://github.com/mac-automation-lab/NIX_IR_Local"

  depends_on macos: :ventura
  depends_on formula: "pnpm@10"

  installer script: {
    executable:   "/bin/bash",
    args:         ["#{staged_path}/NIX_IR_Local-d97b393fdba814b043317e1b12e0a6df79b9eae7/scripts/nix-ir-setup", "setup"],
    sudo:         false,
    must_succeed: true,
  }

  binary "NIX_IR_Local-d97b393fdba814b043317e1b12e0a6df79b9eae7/scripts/nix-ir-setup", target: "nix-ir-setup"

  caveats <<~EOS
    Use Check for Updates in the Composer skull menu for future releases.
    Review only the three NIX-IR Local hooks in Codex and Composer accessibility in macOS.
    Verification runs automatically. Check again with nix-ir-setup verify.
    Removing this setup tool keeps your plugin, app, settings and history.
  EOS
end
