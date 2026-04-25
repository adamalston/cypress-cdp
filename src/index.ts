/// <reference types="cypress" />

import type Protocol from 'devtools-protocol/types/protocol'
import type ProtocolMapping from 'devtools-protocol/types/protocol-mapping'

declare global {
  namespace Cypress {
    namespace CDP {
      type RdpCommands = ProtocolMapping.Commands
      type RdpCommandNames = keyof RdpCommands

      type CdpCommandFnParams<RdpCommandName extends RdpCommandNames> =
        RdpCommands[RdpCommandName]['paramsType'][number] extends never
          ? Record<string, never>
          : RdpCommands[RdpCommandName]['paramsType'][number]
      type CdpCommandFnReturnType<RdpCommandName extends RdpCommandNames> =
        RdpCommands[RdpCommandName]['returnType']
      interface CdpCommandFnOptions extends Partial<Cypress.Timeoutable> {
        log?: boolean
      }
      type CdpCommandFn = <RdpCommandName extends RdpCommandNames>(
        rdpCommand: RdpCommandName,
        params?: CdpCommandFnParams<RdpCommandName>,
        options?: CdpCommandFnOptions,
      ) => Chainable<CdpCommandFnReturnType<RdpCommandName>>

      interface hasEventListenersFnOptions
        extends Partial<Cypress.Timeoutable> {
        log?: boolean
        type?: string
      }
      type hasEventListenersFn = (
        selector: string,
        options?: hasEventListenersFnOptions,
      ) => Chainable<Protocol.DOMDebugger.GetEventListenersResponse>

      type getCDPNodeIdFn = (selector: string) => Chainable<number>
    }

    interface Chainable<Subject = any> {
      CDP: CDP.CdpCommandFn
      getCDPNodeId: CDP.getCDPNodeIdFn
      hasEventListeners: CDP.hasEventListenersFn
    }
  }
}

type InternalCy = typeof cy & {
  verifyUpcomingAssertions: (
    value: unknown,
    options: unknown,
    callbacks: { onRetry: () => Cypress.Chainable<unknown> },
  ) => Cypress.Chainable<unknown>
}

type AnyCdpParams = Cypress.CDP.CdpCommandFnParams<Cypress.CDP.RdpCommandNames>
type CdpLogOptions = Pick<Cypress.LogConfig, 'name' | 'message'> &
  Partial<Pick<Cypress.LogConfig, 'consoleProps'>>

const cdp = (
  rdpCommand: Cypress.CDP.RdpCommandNames,
  params?: AnyCdpParams,
  options: Cypress.CDP.CdpCommandFnOptions = {},
) => {
  const logOptions: CdpLogOptions = {
    name: 'CDP',
    message: rdpCommand,
  }

  if (
    rdpCommand === 'DOM.querySelector' &&
    params &&
    'selector' in params &&
    typeof params.selector === 'string'
  ) {
    logOptions.message += ' ' + params.selector
  } else {
    const limitN = 60
    const paramsStringified = params ? JSON.stringify(params) : ''
    logOptions.message +=
      paramsStringified.length > limitN
        ? ' ' + paramsStringified.slice(0, limitN) + '...'
        : ' ' + paramsStringified
  }

  const log = options.log !== false ? Cypress.log(logOptions) : undefined

  const getValue = () => {
    return Cypress.automation('remote:debugger:protocol', {
      command: rdpCommand,
      params,
    })
  }

  const resolveValue = () => {
    const internalCy = cy as InternalCy
    return Cypress.Promise.try(getValue).then((value) => {
      return internalCy.verifyUpcomingAssertions(value, options, {
        onRetry: resolveValue,
      })
    })
  }

  return resolveValue().then((value) => {
    if (options.log !== false && log) {
      logOptions.consoleProps = () => {
        return {
          result: value,
        }
      }
      log.snapshot().end()
    }

    return value
  })
}

Cypress.Commands.add('CDP', cdp as unknown as Cypress.CommandFn<'CDP'>)

let eventListenerStatus = '' // track most recent failure mode
let eventListenerRun: number | undefined
let maxTimeout = 0

const hasEventListeners = (
  selector: string,
  options: Cypress.CDP.hasEventListenersFnOptions = {},
) => {
  let retryOpts: Cypress.CDP.hasEventListenersFnOptions

  if (options.timeout === 0) {
    retryOpts = options
  } else {
    eventListenerStatus = ''
    const runId = Date.now()
    eventListenerRun = runId // prevent failing the next test
    maxTimeout = options.timeout ?? Cypress.config().defaultCommandTimeout
    retryOpts = { ...options, timeout: 0, log: false }
    setTimeout(() => {
      if (eventListenerRun === runId && eventListenerStatus !== 'Passed') {
        throw new Error(eventListenerStatus)
      }
    }, maxTimeout)
  }

  const logOptions: CdpLogOptions = {
    name: 'hasEventListeners',
    message: `checking element "${selector}"`,
  }

  if (options.log !== false) {
    Cypress.log(logOptions)
  }

  return cy
    .get(selector, { log: false, timeout: maxTimeout })
    .should(($el) => {
      if ($el.length !== 1) {
        throw new Error(`Need a single element with selector "${selector}"`)
      }
    })
    .then(() => {
      const escapedSelector = JSON.stringify(selector)

      return cy
        .CDP(
          'Runtime.evaluate',
          { expression: 'Cypress.$(' + escapedSelector + ')[0]' },
          { log: false, timeout: maxTimeout },
        )
        .then((evaluationResult) => {
          const objectId = evaluationResult.result.objectId

          if (!objectId) {
            throw new Error(`Cannot find element "${selector}"`)
          }

          return cy
            .CDP(
              'DOMDebugger.getEventListeners',
              {
                objectId,
                depth: -1,
                pierce: true,
              },
              {
                log: false,
              },
            )
            .then((listenerResult) => {
              if (!listenerResult.listeners) {
                eventListenerStatus = 'No listeners'
                return cy.hasEventListeners(selector, retryOpts)
              }

              if (!listenerResult.listeners.length) {
                eventListenerStatus = 'Zero listeners'
                return cy.hasEventListeners(selector, retryOpts)
              }

              if (options.type) {
                const filtered = listenerResult.listeners.filter((listener) => {
                  return listener.type === options.type
                })

                if (!filtered.length) {
                  eventListenerStatus = `Zero listeners of type "${options.type}"`
                  return cy.hasEventListeners(selector, retryOpts)
                }
              }

              eventListenerStatus = 'Passed'
              if (options.log !== false) {
                logOptions.consoleProps = () => {
                  return {
                    result: listenerResult.listeners,
                  }
                }
              }

              return listenerResult
            })
        })
    })
}

Cypress.Commands.add(
  'hasEventListeners',
  hasEventListeners as Cypress.CommandFn<'hasEventListeners'>,
)

const getCDPNodeId = (selector: string) => {
  return cy
    .CDP('DOM.enable')
    .then(() => {
      return cy.CDP('CSS.enable')
    })
    .then(() => {
      return cy.CDP('DOM.getDocument', { depth: 50, pierce: true })
    })
    .then((doc) => {
      return cy.CDP('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: 'iframe.aut-iframe',
      })
    })
    .then((iframeQueryResult) => {
      return cy.CDP('DOM.describeNode', { nodeId: iframeQueryResult.nodeId })
    })
    .then((iframeDescription) => {
      const contentDocument = iframeDescription.node.contentDocument

      if (!contentDocument) {
        throw new Error('Cannot find the application iframe document')
      }

      return cy.CDP('DOM.resolveNode', {
        backendNodeId: contentDocument.backendNodeId,
      })
    })
    .then((contentDocRemoteObject) => {
      const objectId = contentDocRemoteObject.object.objectId

      if (!objectId) {
        throw new Error('Cannot resolve the application iframe document')
      }

      return cy.CDP('DOM.requestNode', { objectId })
    })
    .then((contentDocNode) => {
      return cy
        .CDP('DOM.querySelector', { nodeId: contentDocNode.nodeId, selector })
        .its('nodeId')
    })
}

Cypress.Commands.add(
  'getCDPNodeId',
  getCDPNodeId as Cypress.CommandFn<'getCDPNodeId'>,
)

export {}
