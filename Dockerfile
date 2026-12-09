FROM node:24-alpine

WORKDIR /app
# 没有第三方依赖，不用 npm install
COPY package.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
EXPOSE 3000

CMD ["node", "--no-warnings", "src/server.js"]
