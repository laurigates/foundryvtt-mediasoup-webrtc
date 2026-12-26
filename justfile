# foundryvtt-mediasoup-webrtc — task runner. Run `just` (or `just --list`) for recipes.

# Show available recipes.
default:
    @just --list

# Run the Vite dev server (proxies to Foundry on :30000 with HMR).
[group('module')]
dev:
    bun run dev

# Build the ESM bundle + static assets to dist/.
[group('module')]
build:
    bun run build

# Typecheck the TypeScript source (tsc --noEmit).
[group('check')]
typecheck:
    bun run typecheck

# Lint TS/JSON with biome (no changes).
[group('check')]
lint:
    bun run lint

# Auto-format + auto-fix with biome.
[group('check')]
format:
    bun run lint:fix

# Run the Vitest unit suite.
[group('check')]
test:
    bun run test

# Run the Vitest suite with coverage; fails below the thresholds in vitest.config.ts.
[group('check')]
coverage:
    bun run test:coverage

# Remove build, coverage and Playwright output; keeps server/target.
[group('module')]
clean:
    rm -rf dist coverage test-results

# Arguments go to Stryker, e.g. `just mutation --mutate src/auth/broker.ts`.
# Mutation tests of the client: change src/ in small ways, list what no test catches.
[group('check')]
mutation *args:
    bun run test:mutation {{args}}

# Needs cargo-mutants (`cargo install cargo-mutants`); e.g. `just server-mutation -f src/token.rs`.
# Mutation tests of the Rust SFU server.
[group('server')]
server-mutation *args:
    cd server && cargo mutants --in-place {{args}}

# Build the Rust SFU release binary the e2e suite runs (server/target/release/mediasoup-server).
[group('server')]
server-build:
    cd server && cargo build --release

# Builds the bundle and the server first. PW_CHROMIUM_PATH overrides the Chromium binary.
# Run the SFU e2e suite in chromium, firefox or webkit (fake camera/mic, real bundle and SFU).
[group('e2e')]
test-e2e browser="chromium": build server-build
    bun run test:e2e --project={{browser}}-sfu

# Linux only; steps is a comma list of <peers> or <rooms>x<peers>. See tests/README.md.
# Load a local SFU with rooms of real peers; print CPU, memory and quality per step.
[group('e2e')]
load-test steps="2,4,6,8,10": build server-build
    LOAD_STEPS={{steps}} bunx playwright test -c playwright.load.config.ts

# Typecheck + build + lint + tests with coverage — the local CI gate for the module.
[group('check')]
check: typecheck build lint coverage

# Format, lint (clippy, -D warnings) and test the Rust SFU server.
[group('server')]
server-check:
    cd server && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
