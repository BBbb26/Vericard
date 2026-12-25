FROM node:22-slim

WORKDIR /app

# 先装依赖（利用层缓存）；sharp 在 Linux 走预编译二进制，tesseract.js 为 wasm
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

ENV KDZ_PUBLIC=1 \
    PORT=8765 \
    NODE_ENV=production

EXPOSE 8765

CMD ["node", "server.js"]
