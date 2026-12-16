# Pi Demo App

Pi Demo App is an example of how you can implement the various required flows in your app's code.
It aims to show you how to use Pi Platform API on the backend side and Pi SDK on the frontend side of your app.

It is composed of two major parts:

- **frontend**: a single-page frontend app (built with React and Vite)
- **backend**: a backend app (a very simple JSON API built with Express and Mongo)

## Initial Development

Read [`doc/development.md`](./doc/development.md) to get started and learn how to run this app in development.

> **WARNING**
>
> The demo app uses express session cookies which, in the Sandbox environment, are not correctly saved on the client on some browsers.
> To properly test all of the features of the Demo App, use Mozilla Firefox.

## Deployment

Read [`doc/deployment.md`](./doc/deployment.md) to learn how to deploy this app on a server using Docker and docker-compose.

## Flows

To dive into the implementation of the flows that support the demo app features, please refer to
[Pi Demo App Flows](./FLOWS.md).

## App Pionieri · Pi Mainnet

Il dominio Vercel di App Pionieri è https://apppionieri.vercel.app. Non confonderlo con Chat Pionieri Testnet. Prima di promuovere un aggiornamento, verifica il commit del dominio attivo: per il riferimento del 16 dicembre 2026 il deploy serviva `7e5a788` da `fix/blob-media-loading` mentre Main era `3e3cb0f`. Non sostituire le correzioni già online con una build del vecchio Main. Dopo il merge, verifica il commit servito dal dominio e rileggi l’osservazione R9. L’osservazione del deploy non certifica login, allegati o pagamenti.
