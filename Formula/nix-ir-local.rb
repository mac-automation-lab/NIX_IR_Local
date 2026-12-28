class NixIrLocal < Formula
  desc "Install and verify NIX-IR Local for Codex and the macOS Composer"
  homepage "https://github.com/mac-automation-lab/NIX_IR_Local"
  url "https://github.com/mac-automation-lab/NIX_IR_Local.git",
      using: :git,
      revision: "0fb7faf75b9ba26371a6adb9c18d55127437a6c7"
  version "3.27.0"

  depends_on macos: :ventura

  def install
    libexec.install %w[benchmarks macos plugins scripts src NOTICE package.json pnpm-lock.yaml tsconfig.json tsconfig.build.json]
    (libexec/".brew-release").write "#{version}\n"
    # Use the user's Codex and Node paths. Changing the runtime of existing
    # hooks on brew upgrade would invalidate the user's trust decisions.
    (bin/"nix-ir-local").write <<~SH
      #!/bin/sh
      set -eu
      case "${1:-}" in
        --version) echo "nix-ir-local #{version}"; exit 0 ;;
        -h|--help|"") echo "Usage: nix-ir-local check | setup | verify | resume ID | rollback ID | signing (status | list | select <40HEX>)"; exit 0 ;;
      esac
      if ! command -v node >/dev/null; then
        echo "Node.js >=20.11 required. Run brew install node" >&2
        exit 1
      fi
      if [ "$1" != rollback ] && ! command -v pnpm >/dev/null; then
        export PATH="#{HOMEBREW_PREFIX}/opt/pnpm@10/bin:$PATH"
        command -v pnpm >/dev/null || { echo "Run brew install pnpm@10" >&2; exit 1; }
      fi
      exec node "#{libexec}/scripts/homebrew.mjs" "$@"
    SH
  end

  def caveats
    <<~EOS
      Use your usual Codex shell with Node.js >=20.11, pnpm 10 and Swift.
      Run nix-ir-local check, then nix-ir-local setup to install or update.
      Review Codex hooks and macOS permissions yourself when prompted.
      Uninstalling this formula keeps the user's plugin, app and local data.
    EOS
  end

  test do
    assert_equal "nix-ir-local #{version}", shell_output("#{bin}/nix-ir-local --version").strip
    assert_match "nix-ir-local check", shell_output("#{bin}/nix-ir-local --help")
    assert_path_exists libexec/"macos/Skull.swift"
    assert_path_exists libexec/"scripts/install-local.mjs"
    assert_equal version.to_s, (libexec/".brew-release").read.strip
  end
end
