import type { Viewport } from 'next'
import type { ServerFunctionClient } from 'payload'

import '@payloadcms/next/css'
/* THIS FILE WAS GENERATED AUTOMATICALLY BY PAYLOAD. MODIFY AT YOUR OWN RISK. */
import config from '@payload-config'
import * as payloadLayouts from '@payloadcms/next/layouts'
import React from 'react'

import { importMap } from './admin/importMap.js'
import './custom.css'

// Works on Payload 3 and 4: `generatePayloadViewport` only exists in v4. Read with Reflect.get, since
// Turbopack fails the build on a member access to an export the module doesn't have.
const { handleServerFunctions, RootLayout } = payloadLayouts
const payloadViewport = Reflect.get(payloadLayouts, 'generatePayloadViewport') as
  | (() => Promise<Viewport>)
  | undefined
export const generateViewport = async (): Promise<Viewport> =>
  payloadViewport ? payloadViewport() : {}

type Args = {
  children: React.ReactNode
}

const serverFunction: ServerFunctionClient = async function (args) {
  'use server'
  return handleServerFunctions({
    ...args,
    config,
    importMap,
  })
}

const Layout = ({ children }: Args) => (
  <RootLayout config={config} importMap={importMap} serverFunction={serverFunction}>
    {children}
  </RootLayout>
)

export default Layout
