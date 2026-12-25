# Node 24 必需：tesseract.js 6 的依赖 wasm-feature-detect@1.10 含 import.source 语法，
# Node 22 解析不了会在 worker 线程抛未捕获异常导致进程退出（Render 502）。
FROM node:24-slim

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
