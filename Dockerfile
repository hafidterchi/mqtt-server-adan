FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
COPY public ./public
ENV TZ=Europe/Paris
RUN apk add --no-cache tzdata
EXPOSE 3000
CMD ["node","server.js"]
