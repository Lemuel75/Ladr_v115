# No build step, no dependencies to install — just copy and run.
FROM node:20-slim
WORKDIR /app
COPY . .
RUN mkdir -p /app/data
EXPOSE 3000
CMD ["node", "server.js"]
