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

## Subscription processing

The backend includes a job that collects subscription renewals with your own service ids and merchant wallet.
Put your merchant secret seed and service ids in `backend/.subscriptions/settings.env`, check the results of
`yarn subscriptions:preview` from `backend/`, then run `yarn subscriptions:start`.
See [`doc/subscription-processing.md`](./doc/subscription-processing.md) for what it does, its settings and how to
schedule it.

## Flows

To dive into the implementation of the flows that support the demo app features, please refer to
[Pi Demo App Flows](./FLOWS.md).
