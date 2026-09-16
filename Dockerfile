# Сторож сервисов техподдержки. Зависимостей нет — только рантайм Node.
FROM node:22-alpine
WORKDIR /app
COPY watchdog.mjs ./
ENV NODE_ENV=production
CMD ["node", "watchdog.mjs"]
