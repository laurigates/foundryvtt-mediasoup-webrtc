# foundryvtt-mediasoup-webrtc — task runner. Run `just` (or `just --list`) for recipes.

# Show available recipes.
default:
    @just --list

# Run the Vite dev server (proxies to Foundry on :30000 with HMR).
dev:
    bun run dev

# Build the ESM bundle + static assets to dist/.
build:
    bun run build

# Typecheck the TypeScript source (tsc --noEmit).
typecheck:
    bun run typecheck

# Lint TS/JSON with biome (no changes).
lint:
    bun run lint

# Auto-format + auto-fix with biome.
format:
    bun run lint:fix

# Run the Vitest unit suite.
test:
    bun run test

# Arguments go to Stryker, e.g. `just mutation --mutate src/auth/broker.ts`.
# Mutation tests of the client: change src/ in small ways, list what no test catches.
mutation *args:
    bun run test:mutation {{args}}

# Needs cargo-mutants (`cargo install cargo-mutants`); e.g. `just server-mutation -f src/token.rs`.
# Mutation tests of the Rust SFU server.
server-mutation *args:
    cd server && cargo mutants --in-place {{args}}

# Build the Rust SFU release binary the e2e suite runs (server/target/release/mediasoup-server).
server-build:
    cd server && cargo build --release

# Builds the bundle and the server first. PW_CHROMIUM_PATH overrides the Chromium binary.
# Run the SFU e2e suite in chromium, firefox or webkit (fake camera/mic, real bundle and SFU).
test-e2e browser="chromium": build server-build
    bun run test:e2e --project={{browser}}-sfu

# Linux only; steps is a comma list of <peers> or <rooms>x<peers>. See tests/README.md.
# Load a local SFU with rooms of real peers; print CPU, memory and quality per step.
load-test steps="2,4,6,8,10": build server-build
    LOAD_STEPS={{steps}} bunx playwright test -c playwright.load.config.ts

# Typecheck + build + lint + test — the local CI gate for the module.
check: typecheck build lint test

# Format, lint (clippy, -D warnings) and test the Rust SFU server.
server-check:
    cd server && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
