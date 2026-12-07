FROM node:26-trixie-slim

# Official Node images no longer bundle yarn (removed with corepack in Node 25)
RUN npm install -g yarn@1.22.1

# sqlite3 has no linux-arm64 prebuild for recent Node versions; compile it from source
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
